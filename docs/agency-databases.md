# Agency databases: Immigration, Islander Status, NIB, NID and NHIP

Requirements given by the project owner on 2026-12-16. Sections 1–4 record what
was asked for, and section 5 was added on 2026-12-18. "Current state" and "Open questions" are engineering notes, not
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

Where a person applies for an Islander Status card, which shows citizenship. Three
routes qualify:

- **Born in the TCI** to an Islander parent (one is enough): automatically an Islander from
  birth, and is given a card. The child also gets an NID card and joins the NIB,
  automatically, once they are named.
- **Born outside the TCI** with a link to it (a parent, grandparent or
  great-grandparent whose birth certificate shows birth in the TCI): is given TCI
  citizenship and a card.
- **By Grant:** the usual route for a permit holder. The family applies together, and
  once granted the whole family has Islander Status.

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
- NID and NIB read the NPR when a card is checked, so a death or the end of a permit or
  Islander Status takes effect at once. The refresh actions also update their records.

## Open questions

1. **NIB contributions and benefits.** The project owner does not have the details yet.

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
- When a permit or Islander Status ends, coverage goes on hold, and is restored if the person
  regains the right to stay. Members from before this build have no such basis on record, so
  they are not put on hold until the NPR has sent one.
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
