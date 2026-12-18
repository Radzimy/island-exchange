# Agency databases: Immigration, Islander Status, NIB, NID, NHIP and the Civil Registry

Requirements given by the project owner on 2026-12-16. Sections 1–4 record what
was asked for, and sections 5 to 7 were added on 2026-12-18. "Current state" and "Open questions" are engineering notes, not
requirements.

## How data flows

| Database | Run by | Role with the NPR |
|---|---|---|
| Immigration | Immigration Department | Provider: a granted permit adds the person to the NPR |
| Islander Status | Department of Citizenship and Naturalisation | Provider: a granted status adds the person to the NPR |
| NID | Registration and Identity Services Department (RISD) | Consumer: checks the person against the NPR before issuing an ID |
| NIB | National Insurance Board | Consumer of both: verifies ID with the NID, takes data from the NPR |
| NHIP | National Health Insurance Plan | Consumer of both, like the NIB |

## 1. Immigration

Issues permits for long-term legal residence in the TCI:

- **Work permit:** for foreigners granted permission to work.
- **Endorsee permit:** for family members of a work permit holder.
- **Home Owner permit:** for a foreigner who buys property in the TCI. They may
  live there legally but may not work.

Once a permit is granted, this data is sent to the NPR: UIN, first name, middle
name, surname, sex, citizenship, marital status, life status, address, permit type,
permit number, and expiry or withdrawal.

A permit that reaches its expiry date is cancelled. The holder then applies for a
renewal, and the approved renewal's data is sent to the NPR.

When a work permit ends, the endorsee permits of the holder's family end too.

A permit holder's child born in the TCI needs an endorsee permit: the parents apply for
it through Immigration.

## 2. Islander Status

Where a person applies for an Islander Status card, which shows citizenship. Four
routes qualify:

- **Born in the TCI** to an Islander parent (one is enough): automatically an Islander from
  birth, and is given a card. The child also gets an NID card and joins the NIB,
  automatically, once they are named.
- **Born outside the TCI** with a link to it (a parent, grandparent or
  great-grandparent whose birth certificate shows birth in the TCI): is given TCI
  citizenship and a card.
- **By Grant:** the usual route for a permit holder. The family applies together, and
  once granted the whole family has Islander Status.
- **By adoption:** a person adopted in the Islands, while under 18, by someone who has Islander
  Status at the time of the adoption acquires it too. No application is needed.

Once status is granted, this data is sent to the NPR: UIN, first name, middle name,
surname, sex, Islander status and address. The NPR then shows TCI citizenship.

When a permit holder becomes an Islander, their permit ends. Islander Status can be
revoked, or given up by the holder. If the main applicant's status is revoked, the family
lose theirs too; if they give it up themselves, the family keep theirs. The old permit does not come back when status ends, so the person has no
recorded right to stay until they get a new one.

## 3. NIB

The TCI's social security agency. Every citizen and every holder of a long-term
residence permit needs to be a member, including children, endorsees and Home Owner
permit holders. Members contribute and receive social benefits.

At registration, the NIB verifies the person's ID with the NID database and takes this
data from the NPR: UIN, name, date of birth, sex, citizenship, address, and whether they
are an Islander or which permit they hold.

At the NIB screen the officer enters the person's UIN. If the person is found, their
details are filled in, with the photo from their NID card. The screen also simulates the
NPR pushing its data to the NIB when something changes.

## 4. NID

TCI Islanders and long-term residents (permit holders) need an NID card. Short-term
visitors do not.

At the RISD screen the officer enters the person's UIN and searches the NPR. If the person
is found, their first name, surname and date of birth are filled in. The face and
fingerprints are then captured, if the person is old enough, and the card is printed and
issued.

- **From age 12:** face and fingerprint biometrics are captured.
- **From age 14:** the person is also given a digital ID.

## 5. NHIP

The health insurance plan needs a screen that works in the same way as the NIB's.

## 6. Family relationships

Added 2026-12-18. Legal relationships between people (parent and child, husband and wife)
are kept in the NPR, the one place where everyone has a UIN. Each is recorded when an
officer approves the record that shows it, not when someone applies.

## 7. Marriage, divorce and adoption at the Civil Registry

Added 2026-12-18.

**Marriage.** The couple, a marriage officer or a registrar:

1. Creates an account on the public portal, or logs in.
2. Proves the couple's identity with NFC and the digital ID. In a manual application, the
   marriage officer or registrar is responsible for checking the identity of a foreign couple.
3. Applies to the Registrar General's (RG) office for a marriage licence, and pays through the
   e-payment system (payment is left out for now).
4. The request appears in the Civil Registry's workflow. A registrar validates it and creates
   the licence, which is posted to the applicant's account.
5. The marriage officer or registrar solemnizes the marriage and submits the record in the portal.
6. An alert appears at the Civil Registry. The civil registrar validates the record, and on
   approval an electronic marriage certificate is created.
7. A once-off code is sent to the couple's email, to download the certificate.

**Divorce.** The court registrar sends copies of divorce decrees to the RG office every month. Each
is captured in the Divorce Registration, and the RG confirms it. The Civil Register then notifies
the NPR. Output: a divorce certificate, and a certificate of no impediment, which confirms that a
person is legally free to marry.

**Adoption.** The court registrar sends the RG office a copy of the decree once an adoption is
approved. The registrar validates the adoptive parents' identity and captures the adoption in the
Adoption Register. For a child born outside the TCI, with no birth record here, the registrar also
creates the child's profile and gets a UIN from the NPR. The certificate goes to the portal or is
issued on paper, and the NPR gets the new names and adoptive parents. Output: an adoption
certificate and a revised birth certificate.

## Decisions

- **2026-12-16, duplicate checks under 12:** biometrics start at 12, so younger
  Immigration and Islander Status applicants are compared with the registry on date of
  birth, name and parents' UINs. If any two agree, an officer must either link the
  existing person or record that they are different people. Twins always need this
  review. Spelling differences in names are not matched.
- **2026-12-16, duplicate checks from 12:** the ABIS search is still required. If it
  finds nothing, the applicant is also compared, by the same rule, with registered
  people who have no biometrics on file, such as those first registered as children.
  This also catches TCI-born Islanders, whose status should link to the UIN they
  received at birth.
- **2026-12-17, NID enrolment:** the officer enters only the UIN, and the details come
  from the NPR. No ABIS search is made at the NID for now. Immigration and Islander Status
  still need one.
- **2026-12-18, photos:** the photo taken at enrolment is saved in the NID database
  (`nid_photos`) and printed on the card. Fingerprints stay simulated for now.
- **2026-12-18, NHIP coverage:** it goes on hold when a permit or Islander Status ends, and
  is restored if the person regains the right to stay.
- **2026-12-18, adoption:** the Islander Status rule for adopted children, in section 2.

## Current state

- **Immigration is built:** page at `/immigration`, routes under `/api/v1/immigration`,
  tables in `db/migrations/005_immigration.sql`. Every permit change is also stored in
  the NPR's `residency_events`, ready for consumers.
- **Islander Status is built:** page at `/islander-status`, routes under
  `/api/v1/islander-status`, tables in `db/migrations/006_islander_status.sql`. Grants
  are stored in `residency_events` too.
- **NID is built:** page at `/nid`, routes under `/api/v1/nid`, tables in a database of
  its own, `db_nid` (`db/migrations/007_nid.sql`, `009_nid_without_abis.sql` and `010_nid_photos.sql`).
- **NIB registration is built:** page at `/nib`, routes under `/api/v1/nib`, tables
  `nib_members` (`db/migrations/008_nib.sql`) and `npr_updates` (`011_npr_updates.sql`). Contributions and benefits are not built.
  An older draft table in the development database, `nib_insured_persons`, is not used.
- **NHIP is built:** page at `/nhip`, routes under `/api/v1/nhip`, tables in `db_nhip`
  (`004_step2_agency_databases.sql` and `011_npr_updates.sql`). The NHIP card on `/npr` uses
  the same services.
- **Updates from the NPR are simulated:** the NIB and NHIP pages list what has changed in the
  NPR since the agency last heard, push it with a button, and keep a list of what was
  received (`src/services/nprUpdates.ts`). A form on both pages changes an address or
  surname in the NPR, to have something to push.
- **Islander Status at birth is built:** approving a birth on `/npr` makes the child an
  Islander if a parent is one. Registering the child's name there issues the Islander
  Status card, the NID card and the NIB membership.
- **Islander Status by adoption is built:** registering the adoption on `/civil-registry` gives
  the status, the Islander Status card, the NID card and the NIB membership
  (`db/migrations/014_islander_by_adoption.sql`).
- NID and NIB read the NPR when a card is checked, so a death or the end of a permit or
  Islander Status takes effect at once. The refresh actions also update their records.

- **Family relationships are built** for births and permits: table `person_relationships` in
  the NPR (`db/migrations/012_person_relationships.sql`), service
  `src/services/relationships.ts`, shown with the Family button on `/npr`. Not built:
  guardianship, and a screen for an officer to settle relationships that contradict each other.
- **Marriage, divorce and adoption are built:** pages at `/civil-registry` (the RG office) and
  `/portal` (the public), routes under `/api/v1/civil-registry` and `/api/v1/portal`, tables in
  `db/migrations/013_civil_status.sql`. Services: `marriages.ts`, `divorces.ts`, `adoptions.ts`,
  `certificates.ts`, `portalAccounts.ts`, and `civilStatus.ts` for what is sent to the NPR.
  Payment is not built. Two things are simulated: the NFC reader (the card number and digital ID
  are typed in) and email (messages, with their codes, are listed on `/civil-registry`).
- **Only the portal has logins.** The staff pages, `/civil-registry` included, still take an
  officer ID on trust, so they must not be reachable by the public.

## Open questions

1. **NIB contributions and benefits.** The project owner does not have the details yet.
2. **Who may marry.** The minimum age and parental consent, which relatives may not marry, how
   long a licence is valid, whether notice has to be published, and whether both sexes are needed.
3. **Adoption from abroad by someone who is not an Islander.** Does the child need a permit? None
   is given automatically.
4. **Fathers.** When can a father be put on a birth record if the parents aren't married?
5. **Foreign certificates.** Who accepts a foreign marriage or birth certificate as proof?
6. **Family data.** Which agencies may see a person's relationships, especially adoptions?

## Assumptions in the Immigration build

Chosen by engineering and not confirmed by the project owner:

- Date of birth is also sent to the NPR, because the registry and the duplicate check
  need it.
- An applicant born in the TCI already has a UIN. Giving their birth certificate number
  links the permit to it; a number the Civil Registry does not know is refused. If it is
  left out, only the normal duplicate check protects against a second UIN.
- Life status is never changed by Immigration. New people are registered as alive, and
  deaths come from the Civil Registry.
- A renewal gets a new permit number and keeps the same UIN. Expired permits can be
  renewed; withdrawn ones need a new application.
- A permit is valid through its expiry date, TCI time, and is cancelled the day after.
- An endorsee permit needs an active work permit as sponsor and cannot outlast it.
- Family permits ended by a withdrawal are also withdrawn, so they need new
  applications. Those that end by expiry can be renewed after the sponsor's renewal.
- A person can hold different kinds of permit at once, but only one active permit of
  each kind.
- Expired permits are cancelled automatically every day (see "Daily updates"), or at once
  with a button or `POST /api/v1/immigration/permits/expire-due`.

## Assumptions in the family relationships build

Also not confirmed by the project owner:

- Evidence has three strengths: a Civil Registry record, then a certificate an officer of
  another agency checked, then what an applicant declared. A stronger record of the same
  relationship replaces a weaker one, never the other way round.
- An endorsee is the sponsor's spouse, child, or other family. "Other" includes a stepchild
  and makes no legal relationship. The officer can approve without a certificate; the
  relationship is then only declared.
- Parents' UINs on a permit or Islander Status application are recorded as declared.
- A second mother, father or current spouse is recorded and marked for review, unless its
  evidence is the stronger. It does not stop the approval.
- A death ends a marriage but not parenthood. The end of a permit or status ends neither.
- Both parents on a birth must already be in the NPR, so a visitor's child cannot be
  registered here yet.
- Parents on record before this build count as Civil Registry evidence if the Civil Registry
  registered the birth, and as declared otherwise. Endorsees from before it have no
  relationship until a renewal states one.
- Every lookup of a person's family is in the audit log.

## Assumptions in the marriage, divorce and adoption build

Also not confirmed by the project owner:

- Marriage officers and registrars give an authorisation number, and their account works only
  once the RG office has approved it. Email addresses are not verified.
- A couple can apply themselves only if both have an NID card and digital ID. Otherwise a
  marriage officer or registrar applies for them and records the document they checked.
- A visitor gets no UIN. Their marriage is in the Civil Register, and the NPR shows only the
  resident as married. Visitors must show a document that says they are free to marry.
- Both must be at least 18. Parents, grandparents, brothers and sisters, by birth or adoption,
  are refused. So is anyone with a current marriage on record, even one that was only declared.
- A licence is valid for 90 days. Any approved marriage officer with its number can use it.
- A once-off code works once, within 30 days. The RG office can send a new one.
- Marriage does not change anyone's name.
- The RG's confirmation of a divorce must come from a different officer ID than the capture.
- A decree can also end a marriage that took place abroad. The date of the decree is the date
  the marriage ended.
- A certificate of no impediment is issued with a divorce only, for each person the
  registers show as free to marry. It cannot yet be requested separately.
- The death in the TCI of a spouse with a UIN ends the marriage. There is no way yet to record
  the death of a visitor, or a death abroad, so the surviving spouse stays married on record.
- An adopted child must be under 18 on the date of the decree, and adoptive parents need a UIN.
- The registrar lists every parent the child has after the adoption. A birth parent on the
  list stays a parent; the others stop being parents.
- Every decree on the register comes from a TCI court, so every adoption on it was "in the Islands".
- The time of the adoption is the date of the decree. Islander Status starts on that day, and
  the adopter must be an Islander on that day according to the NPR.
- Only a parent who is adopting passes the status on. A birth parent who stays a parent doesn't,
  so the registrar says which each parent is.
- An adopter whose own status is recorded with a later date than the decree passes nothing on, and
  the adoption can't be registered again to correct this.
- The child's permit ends. As at birth, they get an NID card and join the NIB if they are under
  12; from 12 they enrol at the NID in person.
- A child who lost or gave up Islander Status gets it again if an Islander adopts them.
- Parents replaced by an adoption are no longer shown in the family lookup. The original birth
  record is kept but marked `SUPERSEDED`, and the revised birth certificate does not mention the
  adoption.
- A child born in the TCI must have a registered name before the adoption is registered.
- Once the Civil Registry has registered a marriage or divorce, Immigration can no longer change
  the marital status; after an adoption, no application can change the name.

## Assumptions in the Islander Status build

Also not confirmed by the project owner:

- Date of birth is also collected, for the registry and the duplicate check.
- An applicant born in the TCI is linked to the UIN on their birth certificate when the
  Civil Registry has it. Otherwise the normal duplicate checks apply.
- A child is an Islander by birth if either parent was one on the day of birth. A parent
  granted status later does not count. Someone approved as born in the TCI to an
  Islander parent counts as an Islander since their own birth.
- A child first named at 12 or over gets the Islander Status card only, and enrols at the
  NID in person for biometrics. A child who has died can be named but gets no cards.
- A child's name is registered once, at the Civil Registry. Correcting it there is not
  built. NHIP gets the name with the next push.
- Children who are Islanders by birth keep their status if a parent's is revoked.
- The officer checks the proof of descent and the parents' status. The system records
  the relative and certificate number but does not verify them.
- A person can hold one card. Its number stays with the department, not the NPR.
- When an officer enters an existing UIN, in either agency, the date of birth must match
  the registry.
- A Grant can start from an active Work or Home Owner permit. Details and UINs come from
  Immigration, so no new ABIS search is needed. The system does not check how long
  someone has lived in the TCI.
- A Grant is decided for the whole family at once. If someone joins the family or loses
  their permit before the decision, the application must be rejected and sent again.
- A work permit holder with family on endorsee permits cannot use the other two routes,
  because the family would be left without permits. They apply by Grant.
- An Islander cannot be given a permit.
- A permit that ends this way is marked `SUPERSEDED`, to tell it apart from a withdrawal.
- When status ends, the NPR shows the citizenship held before it was granted, or blank
  if there was none on record.

## Assumptions in the NID and NIB builds

Also not confirmed by the project owner:

- The officer compares the details on screen with the person in front of them; the system
  no longer asks for them to be typed in. Every search is in the audit log.
- Someone without a first name and surname in the NPR, such as a newborn who has not been
  named, cannot get a card yet.
- A card lasts 10 years, or until the permit ends if sooner. A child's card ends on their
  12th birthday at the latest, when biometrics are due.
- A renewed permit does not extend a card already issued; the person gets a new card.
- Biometrics are taken once, so a replacement card shows the same photo. Children under 12
  have no photo.
- The photo comes from the computer's camera or a file. No fingerprint scanner or card
  printer is connected: the scan is simulated and only a reference is stored, and the card
  prints through the browser.
- Each time a card's photo is opened, by any agency, it is recorded in the audit log. The log
  has no column for the person or the officer, so it shows that a photo was opened and by
  which agency, not whose photo it was.
- The digital ID is a number that stays the same when a card is replaced. It is issued
  with the card from age 14, or by a button for a holder who has turned 14.
- Because the NID's captures are not searched in ABIS, they are no longer recorded in the
  NPR's `person_biometrics`. The duplicate check therefore keeps comparing the details of
  people whose only biometrics are the NID's.
- The NIB needs a valid NID card to register someone. The officer compares the photo and
  details with the person, so the date of birth is no longer typed in. The photo stays in the
  NID database; the NIB and NHIP only show it.
- NIB members who die or lose the right to stay become inactive, not deleted, and become
  active again if they regain it.
- Both refresh actions run automatically every day (see "Daily updates"), or at once with
  a button.

## Assumptions in the NHIP build

Also not confirmed by the project owner:

- The same people can join as at the NIB, and they also need a valid NID card.
- Every newborn is enrolled by the push, as before, whatever their parents' status.
- Members from before this build have no right to stay on record, so their coverage is not
  put on hold until the NPR has sent one.
- A death puts coverage on hold until an officer approves it (coverage ends) or rejects it
  (coverage is restored). Rejecting it does not change the NPR.

## Daily updates

The gateway expires permits, then refreshes NID cards and NIB members, then pushes to NHIP
(`src/services/dailyUpdates.ts`):

- It does this when it starts, which catches up on any days it was off, and then within
  five minutes of each midnight, TCI time.
- If a step fails, it is logged and tried again every five minutes. The other steps still
  run.
- The results are in the gateway log, and each record changed is in the audit log.
