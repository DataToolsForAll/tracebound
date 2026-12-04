# Tracebound privacy policy

Last updated: 4 December 2026

Tracebound is a Forge app for Jira. It runs entirely on Atlassian's Forge platform. It has no
servers of its own, makes no calls to anything outside your Atlassian site, uses no AI or language
model service, and sends no data to the developer.

## What it reads

With the permissions you grant at install (read Jira work, write Jira work, app storage), Tracebound
reads the issues, links, statuses and change history of the projects where you use it. It reads them
when you open its pages, panels or Rovo actions, as the user who is viewing them. A few background
reads run as the app itself: the list of Jira statuses (cached for 10 minutes), the checks on the
Tracebound setup page, and the optional sample-data job, which starts only after it has checked the
permissions of the user who asked for it.

## What it stores

Tracebound does not record who did anything. It does not store Atlassian account IDs, or names,
email addresses or other profile details taken from people's Jira accounts. The only text it keeps
is text people typed (issue summaries and changed field text, reasons), described below. Records
made before the 4 December 2026 update are the exception described under "Records made before the
4 December 2026 update" below. It stores the following in Forge storage, which Atlassian hosts for
your site. Nothing leaves your site's Forge storage.

- Project settings you save (labels or issue types, link types, extra fields) and when they were
  last saved.
- The audit log: each settings change, clearance, re-verification task, baseline and sample-data
  run, with what was done, when, and any reason typed. It records what was done and when, not who did
  it. A clearance record also keeps the before and after text of the field that changed (for example
  the old and new requirement description), so the log shows what was judged not substantive. Before
  that text is stored, @mentions and account IDs in it are replaced with "[mention]".
- Clearances: which test and requirement they apply to, the reason, the time, and a fingerprint of
  the change.
- Re-verification pointers: which task was created for which test and change, so a second click does
  not create a duplicate.
- Release baselines: a snapshot of the trace matrix (issue keys, summaries, states and a hash of each
  issue's text) and when it was frozen.
- Sample-data runs: the state of each run and the keys of the issues it created.
- Short-lived technical keys: a cached list of Jira statuses (10 minutes) and a health-check key
  (1 minute).

Reasons people type when they clear a flag are stored exactly as written and stay in the audit log,
so do not put names, email addresses or other personal details in them. Issue text that Tracebound
keeps (summaries in baselines, before and after field text in clearance records) is stored as it was
in Jira, except that @mentions and account IDs in clearance records are replaced; a name someone
typed into a summary or description as plain words stays in that text. People fields (user or group
pickers) cannot be chosen as extra fields, because their history is people's names: settings that
name one are refused. If settings saved before the 4 December 2026 update still name one, a
clearance does not store that field's before and after text.

When you open a suspect change, Tracebound shows who edited the field, read live from Jira's change
history; the Rovo "list suspects" and "change impact" answers include that person's account ID for
the same reason. That information comes from Jira each time and is not stored by Tracebound.

### Records made before the 4 December 2026 update

Versions of Tracebound in use before the 4 December 2026 update stored the Atlassian account ID of
the person who did each action. Records made before the 4 December 2026 update keep, inside the
stored record, the Atlassian account ID of the person who did the action: in audit records and in
baseline snapshots it is part of the tamper-evident hash and cannot be removed without breaking
verification. Older clearance records in the audit log may also hold @mentions (which contain account
IDs) in the stored field text, and, if a user or group picker field had been chosen as an extra
field, the names from that field's history.

That account ID is no longer shown or returned: Tracebound leaves it out of everything it sends to
your browser or to Rovo, and shows stored @mentions as "[mention]". Names from a people field in an
older clearance record are still shown as stored. Settings, clearances, the list of baselines and
finished sample-data runs that still carry an account ID lose it the first time the project's
Traceability page, or the project list on the Tracebound admin page, is opened after the update (a
sample-data run still in progress loses it when its job next saves it); the audit records and
baseline snapshots keep it, because changing them would break verification. It is
deleted with the app's storage on uninstall. Tracebound never copies an old account ID into a new
record.

## What it writes to Jira

Only when you ask it to: sample data (clearly labelled issues and links, which "Remove sample data"
deletes) and re-verification tasks. A re-verification task is an ordinary Jira issue in your project:
its description contains the before and after text of the change, and it is assigned to the test's
assignee if the test has one.

## Deleting data

Uninstalling the app removes its Forge storage according to Atlassian's Forge data retention rules.
"Remove sample data" deletes the sample issues it created and the clearances tied to them; audit
records and the sample baseline are kept until uninstall so the log stays verifiable. Tracebound has
no feature to delete or anonymise individual audit records or baselines.

## Contact

Tracebound is provided by Data Tools for All.

Questions or requests: email datatoolsforall@gmail.com, or open an issue at
https://github.com/DataToolsForAll/tracebound/issues. Please send anything personal or confidential by
email rather than in a public issue.
