# Campaign setup: New campaign and campaign Settings (CS)

Supervisors said creating a campaign was hard: the builder's "How agents work" step put every
setting on one long screen. This redesign gives New campaign (`/agency/campaigns/new`) and a
campaign's Settings (`/agency/campaigns/:id/settings`) the same four steps, built from the same
components. Asked for by Manas on 2026-11-22, with mock-ups. The mock-ups show the experience to
aim for; the content, limits and wording follow what this repo supports.

## 1. Rulings

| ID | Ruling | Status |
|---|---|---|
| CS1 | **Four steps, one set of parts.** 1 *Name & number* ("Who customers see"), 2 *Customers* ("Upload the list"), 3 *Purpose & buttons* ("What agents can pick"), 4 *Agents & timing* ("Who calls, and when"). New campaign goes through them in order; any step already reached can be opened again. Settings shows the same four as tabs, with the same components in edit mode and the one save bar it already has. The Review step is gone: the footer's "Ready" line and the step cards' needs-fixing marks do its job | **Decided — changed** (Manas, 2026-11-22) |
| CS2 | **Purpose first, then buttons.** Step 3 opens with starting points: *Payment reminder* (the Collections set, AS4), *Sales / leads*, *Survey / feedback*, *Appointment* and *Start blank*. Picking one fills the buttons, and everything stays editable. The presets live in the console and send an ordinary catalogue. Picking a different starting point after editing asks first | **Default, pending Manas** |
| CS3 | **One sentence per button.** Each button reads as a sentence: "When the agent picks *No one spoke* → *try again after 4 hours, up to 2 times*. Then *stop calling*. Counts as success: *No*." Each choice in the sentence is a field the outcome entry already has (`retry`, `requires_datetime`, `requires_promise`, `terminal`, `suppress`, `is_success`, `requires_note`, `icon`). Settings the sentence does not cover (overrides, promise follow-up, the code) are under "More options" on the row. The server and wire are unchanged | **Default, pending Manas** |
| CS4 | **The agent's view beside the buttons.** Step 3 shows the buttons as the agent will see them, drawn by the station's own tile parts, so the preview cannot drift from the real screen. The order is the number key | **Default, pending Manas** |
| CS5 | **No language choices yet.** The mock-ups' screen language, agent languages and translated labels are left out. Languages are a later piece of work | **Decided** (Manas, 2026-11-22) |
| CS6 | **Bad rows are counted, never fixed in the app.** Step 2 shows chips: "1,240 customers ready", "12 rows have a bad phone number. They will be left out" (with the existing download), "8 on the Do Not Call list. They will be left out", and "N already in this campaign" when there are any. There is no in-app "See & fix" (it was already the rule that bad rows are fixed in the spreadsheet and uploaded again) | **Decided** (Manas, 2026-11-22) |
| CS7 | **Excel or CSV.** Customers and a campaign's Add contacts take an Excel workbook (`.xlsx`) as well as a CSV; a legacy `.xls` is not offered, and the server refuses one, and a protected or unreadable workbook, in its own words. Only the workbook's first visible sheet is read: the file row says which ("Read from the sheet ‘Customers’."), and counts any other sheets that were not read, naming the first five in quotes ("and 295 more" after them), with how to import them: move those customers to the sheet that was read, named, since the first tab can be a hidden one. The server stores the sheet as CSV, so the check, the import and the rejected and skipped downloads are as for a CSV (the downloads stay CSV files, named without the `.xlsx`, or the `.xlsm` of a macro workbook the picker does not offer but the server reads by its content). Choosing another sheet is not in the first cut (Manas, 2026-11-25). A number cell is stored as the sheet shows it (`1,25,000.00`, `15%`), except a whole number in a column whose header looks like a phone column's, which is stored in full digits. The rules are IM8 in `docs/decisions.md`. The copy reads "Upload an Excel or CSV file. We check it for you." and "Choose a file"; while an Excel file is sent and read, "Uploading and reading the file…". Both screens take a dropped file as well as a picked one, one at a time, and Add contacts offers "Choose another file" before the check. A refusal is shown in the server's words, except a size refusal the server did not write (nginx's 413 page), which says "This file is too large. A file can be up to 512 MB." with the account's limit. It replaced "CSV only for now" (ClickUp "Campaign customer upload: accept Excel (.xlsx) as well as CSV") | **Decided** (Manas, 2026-11-24: accept Excel; 2026-11-25: the sheet and cell rules, IM8, numbers as shown with phone columns by value, no sheet picker in the first cut) |
| CS8 | **The phone column is found, not asked.** When the column analysis is sure which column holds the phone number, step 2 checks the file straight away and shows the chips. The column mapper opens only when it is not sure, or when the supervisor asks ("Change columns"). Continue imports the checked file ("Add 1,240 customers") and moves on. A file is never imported unchecked from this step | **Default, pending Manas** |
| CS9 | **The card is picked where the columns are.** Step 2's table of sample rows has a switch on each column: "Tick what goes on the customer card." The switches follow the customer card's rules (AS19): the name, the line under it, and up to `AGENCY_FACT_FIELDS_MAX` (4) facts. When the limit is reached, the other switches are disabled and say why. The line under the table says agents see every other column under More details (AS20), which Settings can turn off. Phone numbers in the preview stay partly hidden | **Default, pending Manas** |
| CS10 | **Agents are picked in the builder.** Step 4 lists the account's agents as cards with tick boxes. New campaign staffs them when it saves (the draft must exist first); Settings stages ticks and applies them with the save bar, using the assignment routes the campaign page already uses | **Default, pending Manas** |
| CS11 | **Hours as choices.** "When to call" offers *9 AM – 6 PM*, *9 AM – 8 PM* (today's default) and *9 AM – 9 PM*, plus *Custom* (start, end, time zone). The days are pills. Nothing about the server's defaults changes | **Default, pending Manas** |
| CS12 | **One "doesn't pick up" rule, defaults kept.** "Make up to *3 calls* in all, *2 hours* apart. If the line is busy, switched off or the call can't connect, the same rule applies" writes one rule to the customer-side unanswered results (`no_answer`, `busy`, `failed`); the server counts the first call, so the sentence counts calls, not tries. Agent-side failures keep their own bound. When the results differ, the sentence says so ("Different rules for …") with "Use one rule for all", and the full table is under Advanced. **A new campaign keeps the server's defaults** (no answer every 60 min × 3, busy every 15 min × 4, failed every 120 min × 2), so it opens on "Different rules"; the builder seeds no single rule | **Decided — keep** (Manas, 2026-11-23: "Keep the defaults") |
| CS13 | **Advanced, folded.** "Advanced settings (most campaigns don't need these)" holds what the four steps do not show by default: the full retry table, the abandonment limit (with the abandonment grace beside it, AG2), automatic outcomes for unanswered calls, redial from wrap-up, contact assignment, inbound callers to the same agent and break limits. The carrier account stays on step 1 beside the numbers (only when there is a choice), because it decides which numbers are offered. Folded, with the same look; open when one of them needs fixing | **Decided** (Manas, 2026-11-22: "add it with similar theme") |
| CS14 | **Only what exists.** The mock-up's "Let AI pre-pick the outcome" is not a feature here and is not shown. Recording and the call summary are, with the same gates as today (`agency.recording`, `agency.analytics`), shown disabled with a reason when the account cannot use them | **Decided** (Manas, 2026-11-22) |
| CS15 | **Start from the builder.** The last step's footer reads "Ready: 1,240 customers · 6 agents · 9 AM – 6 PM · 6 days a week", with *Save as draft* and *Start campaign*. Start saves, staffs, then starts (`POST …/start`). If the start is refused, the draft stays saved and the refusal is shown in plain words, with a link to the campaign | **Default, pending Manas** |
| CS16 | **Settings anchors keep working.** The section ids in `utils/campaignSettingsSections.ts` are link targets and search targets. Each id still exists on the page, now inside the tab it belongs to; a link to `…/settings#<id>` opens that tab and scrolls to it | **Settled** (existing rule) |
| CS17 | **Templates start the steps.** With campaign templates on (`docs/campaign-templates.md`), New campaign's "Start from" sits above the four step cards, as a slim card: the template it starts from, "Use this template" for another, and the notes. It fills every step. It is locked once the draft exists, as before. With the flag off or the read failing, it is not shown and the steps start from the built-in settings | **Default, pending Manas** |
| CS18 | **Where each setting came from, where it is edited.** Review's source chip and per-section Reset move into the steps: each template section shows its source chip (`SOURCE_CHIP_LABELS`: the account template, the organisation template, built-in, or changed for this campaign) and Reset in the heading of the block that edits it. Numbers are on Name & number. Outcomes are on Purpose & buttons. Hours, retries, wrap-up, recording, the agent screen, safety, breaks, assignment and inbound are on Agents & timing, in its main blocks or under Advanced. A step card whose section changed carries no extra mark; the chip says it | **Default, pending Manas** |
| CS19 | **A template's script on Purpose & buttons.** A script a template brings shows on Purpose & buttons, under the buttons, as Settings shows it. A script whose keys the uploaded card cannot fill (CT22, CTC10) is held back there with the fix, and Save and Start wait for it, as Review did | **Default, pending Manas** |
| CS20 | **Starting points and templates are different things.** A template is a whole campaign's settings; step 3's starting points (CS2) only fill the buttons. Step 3 calls its cards "What is this campaign for?", never "template" | **Default, pending Manas** |
| CS21 | **The template editor looks like the steps.** Settings › Campaign templates' editor groups its sections under the same step cards (Name & number for the numbers, where an account template has them; Purpose & buttons; Agents & timing), with the same parts as New campaign and Settings. Each section keeps its "Use …" or "Set in this template" choice | **Default, pending Manas** |
| CS22 | **"Then send WhatsApp" on each button.** With `agency_automations_enabled` on and the account linked to MagickVoice, each button's row on Purpose & buttons (New campaign and Settings, any status) offers "Then send WhatsApp" under its sentence: the WhatsApp number, the template (its language shown; one that cannot be sent marked with why, in words), one row per part of the message the template needs, each filled from the server's list of values for that kind of outcome, a column of the customer's row or fixed text, and an example of what is filled in when the template gives examples. A row's line under its name says what it sends. Without a link, one line points to Settings › Integrations (linked for those who may connect). The model, the gates and the rulings are `integrations.md` MV85–MV95 | **Default, pending Manas** |
| CS23 | **WhatsApp after an unanswered call, under Advanced.** Step 3 already shows the unanswered outcomes under Advanced, in "When a call is not answered" (the automatic outcomes, OD1–OD8), so their messages are there too: "WhatsApp after an unanswered call", one "Then send WhatsApp" per outcome of the unanswered set (No answer, Busy, Failed, Abandoned, Invalid number), each a `call.unanswered` rule naming that one outcome, offered only the values such a call has (MV65). Not on Agents & timing's "doesn't pick up" rule: that is about calling again, and step 4 has no outcomes. A finding in one opens Advanced, as the automatic outcomes' do | **Default, pending Manas** |
| CS24 | **Other rules under the buttons.** Rules the editor does not edit (a rule over several outcomes; a WhatsApp rule on a campaign trigger; the automatic close; an outcome no button has; **amended 2026-11-30, CS26:** an automation after one outcome or on one of the campaign's changes is edited, no longer listed here) are listed under the buttons, read-only and in words, and saved as they are; each has its own Remove. Shown with the flag on, linked or not. **Amended (2026-11-29, with MV93):** wherever the rules are listed (the editor, or this list without a link or with the link unreadable), a save sends `automation_rules` whole, so a rule removed here stays removed | **Default, pending Manas** |
| CS26 | **Automations, and the campaign's own changes.** Each outcome the rule editor shows also offers "Then run automation" beside "Then send WhatsApp": the MagickVoice automation to start, picked from the linked account's list (only an active one; a paused or draft one greyed with why), and the values it gets, each named (the automation's own names offered) and filled from the server's values for that kind of outcome or fixed text. Under Agents & timing's Advanced, "Automations when the campaign changes": "When this campaign is paused / stopped / completed", each with "Then run automation" only, its values the campaign's name, what it did and, on a pause, why. A finding in one opens Advanced and marks Agents & timing. The model and the rulings are `integrations.md` MV140–MV146 | **Default, pending Manas** |
| CS25 | **Messages follow their button.** A new button's code follows its name, so a rename that moves the code moves its messages (each message follows its own button's row, so a name typed key by key past another button's code never leaves the message on that button); removing a button removes its messages, and the open row says so beside Remove first; a starting point that replaces the buttons asks first, and says its messages go with them. A rule the editor does not edit is never changed this way (MV90) | **Default, pending Manas** |

## 2. Shared parts

Presentation pieces with no campaign knowledge live in `apps/console/src/components/campaign-setup/`
(step cards, choice cards, pill groups, sentence selects, switch rows, status chips, the Advanced
fold, the setup card). The four step components live in
`apps/console/src/pages/campaigns/agency/setup/` and are controlled: state in, changes out. New
campaign and Settings each own their state, saves and leave guard, and render the same steps.
Rules stay in the pure modules (`agencyCampaignConfigForm`, `agencyColumnMapping`,
`builderFlow`, and `outcomeRule` for CS3's sentence).

## 3. Build status

Built in phases on one branch: the shared parts, then the three step bodies in parallel, then New
campaign, then Settings.

- **New campaign** (`pages/campaigns/agency/CampaignBuilderPage.tsx`): built. The four steps in
  order behind the step cards (only Name & number opens until the name and a number are in); the
  Review step and the summary rail are gone (CS1): a finding marks its step card and is named in
  the footer with "Go to …", and the last step's footer reads "Ready: …". Customers' footer action
  is `customersContinue` (CS8); the agents ticked on step 4 are staffed after each save (CS10).
  Start campaign saves, staffs, then starts; a step that fails stops the rest, leaves the draft
  saved and says why, in words (`lifecycleRefusalMessage`), with a link to the campaign; started,
  the campaign's page opens (CS15). Start is held, with its reason, until customers have been
  added in this visit, since the server refuses a campaign with nothing to dial. The daily target,
  the number display and the break limits are set on step 4 and go in the same PATCH Settings uses.
- **Campaign templates in New campaign** (CS17–CS20, `docs/campaign-templates.md` §7): built. With
  the flag on, "Start from" (`StartFromPanel`) is a slim `SetupCard` above the step cards, locked
  once the draft exists; `useBuilderTemplate` fills every step, the agent screen and break limits
  included. Each section's chip and Reset (`SectionSource`) reach the steps through their
  `sectionSources` prop and sit at the block that edits the section (the table in
  `campaign-templates.md` §7); the steps know nothing of templates. A template's script is a
  Script card under the buttons (`BuilderScriptCard`), and one the roster's card cannot fill marks
  Purpose & buttons and holds Save as draft and Start, the footer pointing at it. A template that
  replaces the buttons bumps step 3's `buttonsReplaced`. The chips read "Account template",
  "Organisation template", "Built-in" and "Changed for this campaign". Flag off or the read
  failing: none of it shows.
- **Campaign Settings** (`pages/agency/AgencyCampaignSettingsPage.tsx`): built. The same four steps
  as tabs (`StepCards` in tabs mode) with one save bar and one leave guard; a tab with an unsaved
  change carries a dot, one with a finding the needs-fixing mark, and a refused or blocked save
  brings forward the tab holding the field. All four panels stay mounted, so every section id is
  on the page; `utils/campaignSettingsSections.ts` names each section's tab (and whether it sits
  under Advanced), and `…/settings#<id>` opens that tab, opens Advanced when needed and scrolls to
  it (CS16). Customers holds the card editor and Lifecycle and uploads; Purpose & buttons holds the
  Script under the buttons; Agents & timing stages the ticked agents with the save bar and applies
  them after the PATCH, a failed tick staying unsaved (CS10).
- **The template editor** (CS21): built; its tabs and section editors are in `docs/campaign-templates.md` §7.
- **The rule editor** (CS22–CS25, `integrations.md` MV85–MV95): built (2026-11-29). One rule's
  editor is `components/agency/automations/WhatsAppRuleEditor.tsx`; "Then send WhatsApp" for one
  outcome `OutcomeWhatsAppRules.tsx` (with the gate's line and the other rules), the unanswered
  outcomes `UnansweredWhatsAppRules.tsx` and a template's section `TemplateAutomationsSection.tsx`.
  The gate and the two reads are `AutomationEditorContext.tsx` (`useAutomationEditor`), which each
  page provides around Purpose & buttons; the step reads it, so the step stays controlled and knows
  nothing of the reads. The rules are `config.automationRules`; their form rules are
  `utils/integrations/automationRuleForm.ts`. `validateConfig` and `buildConfigPayload` take the
  rules only where the editor is shown (MV93).
- **Automations** (CS26, `integrations.md` MV140–MV146): built (2026-11-30). One automation rule's
  editor is `components/agency/automations/AutomationRuleEditor.tsx`, offered by
  `OutcomeWhatsAppRules.tsx` beside "Then send WhatsApp"; the campaign's own changes are
  `CampaignAutomationRules.tsx`, under `AgentsTimingStep`'s Advanced (both pages give it the editor's
  context, as they do Purpose & buttons).
- **Excel upload** (CS7): built. The picker's list, its label, the sheet notice's words, the busy
  line, the size refusal's words and the download name live once in `utils/agencyCustomerFile.ts`;
  taking a file (drop or picker, one at a time, the picker cleared after each pick so the same
  file can be tried again) is `hooks/useCustomerFileDrop.ts`, used by both screens.
  `pages/campaigns/agency/SheetNotice.tsx` shows the notice, as a status, in Customers' file row
  and above Add contacts' columns. It rides in the upload's response (`AgencyUploadResponse.sheet`),
  so it stays while the file does, across steps.
