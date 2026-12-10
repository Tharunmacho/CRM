# Designations and job orders

A designation describes a type of job (the job title). An order records a particular employer's openings and terms for that designation (the client's job). Source: PRD page 3. Requirement: **JOB-01**.

## Roles and preparation

All three roles can create designations and orders. Prepare an active employer and its client contact first. Required skills must describe actual capabilities; the system does not infer an industry or collapse different trades into aliases.

## User journey

1. Open **Jobs** (or a client's page) and choose **New job**. A small popup asks only for the job title: choose a saved title (each shows how many clients already have a job with it) or type a new one. Titles match ignoring case and spacing, so "welder" reuses "Welder" and a title is never saved twice. A title can have up to 160 characters. **Continue** saves nothing: it closes this popup and opens the details popup.
2. The details popup is a second popup in the New agency popup's look: **New job** with the job title under it, tagged **New title** or **Saved title** (**Change** goes back to the title popup; everything typed is kept). The details are on tabs, one clean card each, and the popup keeps its size when you switch: **Requirements** (opened first: the **Client** checklist, then age, gender, education, salary and currency), **Skills** (responsibilities, required skills, minimum experience; these are shared by every job with the title), **Location** (country, city, openings, deadline, contract period, benefits) and **Interview**. Switching tabs keeps what was typed. The Client field ticks one or more active clients, one line each; the search and **New client** sit on its head row, and **New client** adds one and ticks it. A client that already has an open or on-hold job with this title shows **Already has this job** and cannot be ticked; a filled or closed job does not stop a new one. Started from a client's page, that client is ticked already. About five clients show at a time and the list scrolls down. On a short screen the popup body scrolls inside while the header, tabs and buttons stay in view; on a phone the popup fills the screen.
3. Nothing is saved until **Create job** (**Create N jobs** for several clients), which stays off with "Choose the client to create the job." until a client is ticked: a job cannot exist without its client. It makes one job per ticked client with what was typed, each in one transaction with its title: a new title is added with the requirements typed, and changed requirements update the saved title (refused if someone changed that title meanwhile). Country and city left blank take each client's own place, with that country's currency unless one was picked by hand. If a box needs fixing, Create job opens the tab that holds it (marked with a dot) and shows the reason under the box. If some clients fail, the popup names them under each client and keeps the jobs already made; **Create job** then reads **Try again** and retries only the rest, and a job whose answer was lost shows as already made instead of being created twice. Cancel or closing the popup asks before typed details are discarded.
4. One job opens on its own page. Several jobs open the Jobs list filtered to the title, the new rows lit up.
5. On the job page, **Job details** shows every field. **Edit** (also the row's Edit on the Jobs list) turns the same grid into the form: the job (title, client, status), then **Responsibilities and skills** (responsibilities, required/additional skills, minimum experience), **Candidate requirements and salary** (age, gender, education, salary per month, currency), **Location and openings** (country, city, openings, deadline, contract period, benefits) and **Interview** (interview date). The title and client can change only while the job has no candidates. Errors stay under their boxes. Cancel, a link inside the app, or closing the tab asks before unsaved changes are lost (the browser's Back button cannot be held).
6. Use **Match candidates** to move into the [matching workflow](13-order-matching.md). Each successful match creates an application rather than merely adding a name to a shortlist.
7. Change an order to **On hold** when new matching should pause. Reopen it when appropriate. Existing application history remains visible.
8. Review selected and deployed counts separately. The final ticket stage determines deployment and filled status; a selection or submission does not fill an opening.
9. Close or delete only when the server permits it. A designation or employer with linked history cannot be casually removed.

## Screen and backend contract

Responsibilities (the designation description), required/additional skills and minimum experience belong to the job title and are shared by every client's job with it; the job page says so ("Shared by every client's “Welder” job (3 jobs). A change here applies to all of them.") and saving a change updates the title. The details form uses `PUT /api/orders/{id}/job-details` to save title requirements and order terms in one transaction. If the job or the requirements being edited have changed, refresh before saving again. Salary/currency and the optional `ageRequirement`, `genderRequirement` and `educationRequirement` belong to the individual order. Age and gender accept up to 120 characters each; education accepts 2,000. Free text preserves the employer's wording, including age ranges, without inventing a requirement or adding a matching gate. The optional interview date falls on or before the deadline when both are set.

Order forms validate numeric openings/amounts and supplied dates, maintain explicit currency and require valid active parents. Orders carry no generated number: an order is named by its job title and company ("Welder · Al Noor"). Editing must preserve the application relationships. Creating a job uses `POST /api/orders/new-job` once per ticked employer, with the title's requirements when they were typed or changed. Each request resolves the title and checks for an open or on-hold job under a transaction lock, including when two people submit together. The general orders API continues to support intentionally distinct orders for the same employer and title.

`POST /api/orders` and `PUT /api/orders/{id}` return these fields in the same camelCase shape as the workspace/bootstrap order list. Blank or null requirements clear the corresponding value; omitting a new field on an existing-client PUT preserves its saved value. Changes appear in the order audit history. Migration `0037_order_requirements` adds three nullable columns to `crm_job_orders` without defaults or backfill; existing jobs and designation requirements remain unchanged.

The Jobs list, the job page's matched candidates and the client page's jobs and candidates keep their column headers and scroll horizontally inside their panels on narrow screens. Each Excel download includes all rows matching the table filters, in displayed order across pages. Number of profiles counts each candidate once per job across active and deployed applications. Filled counts deployed placements. The Jobs list uses `POST /api/orders/export` with the ids in their on-screen order: S.No, Job, Client, Location, Salary (per month), Currency, Openings, Filled, Number of profiles, Deadline and Status (**Overdue** when an open job's deadline has passed in the agency's time zone). The other tables use the shared table download (`POST /api/exports/table`).

The order page shows openings, active matched applications, selected candidates, deployed candidates and closed history. **Filled** depends on deployments against openings. Closing requires resolution of active applications. Lowering capacity cannot bypass existing deployment constraints. Concurrent final-stage completions recheck capacity under the order lock.

## Recovery and handoffs

Invalid amounts, dates or parent choices stay visible for correction. If an order changes to On hold while a matching drawer is open, the save must reject the stale action. A saved edit followed by a failed refresh should reload the order rather than create it again. Unmapping and remapping are covered separately; they are not an order-delete workaround.

## Acceptance checklist

- [ ] Create a job with a new title for two clients: the title is saved once and each client gets its own job.
- [ ] Start a second job with the same title: a client with an open or on-hold one shows **Already has this job**.
- [ ] Fill in a new job's requirements on its page and reopen it without data loss.
- [ ] Change the shared skills on one job and see them on the other client's job with the same title.
- [ ] Try to leave the job page with unsaved changes and confirm it asks first.
- [ ] Hold the order and verify a stale matching attempt fails clearly.
- [ ] Confirm selected candidates do not increment deployed count.
- [ ] Complete two final stages competing for the last opening; capacity cannot be exceeded.
- [ ] Attempt parent/designation deletion with linked history and verify protection.
- [ ] Download the Jobs list to Excel and compare it with the rows on screen.

## Current implementation and remaining acceptance

Designation/order CRUD, validation, active-parent checks, history protection and deployment rules are implemented and covered by master-data/application tests. The employer filter scopes order counts and lists; creating from a client's page ticks that client. Order detail refreshes its context before showing actions and explains why a held/closed/filled order cannot accept new matches. Currency and commercial terms still need owner review with actual agency examples.

Implementation: [Jobs screen](../../frontend/src/screens/jobs/jobs.tsx), [New job popups](../../frontend/src/features/jobs/components/job-dialogs.tsx) ([title](../../frontend/src/features/jobs/components/job-title-dialog.tsx), details in the [job details form](../../frontend/src/features/jobs/components/job-details-panel.tsx)) and [its rules](../../frontend/src/features/jobs/new-job.ts), [order detail](../../frontend/src/screens/jobs/order-detail.tsx), [job details form](../../frontend/src/features/jobs/components/job-details-panel.tsx), [client detail](../../frontend/src/screens/clients/client-detail.tsx), [Jobs export](../../backend/app/api/routers/data.py), [application API](../../backend/app/api/routers/applications.py).

Note: the New job details popup is shown as four tabs (Requirements, Skills, Location, Interview), one card per tab; the client list is on Requirements.
