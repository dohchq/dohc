# Canvas examples

## Build an app with your coding agent

Try four coding tools on Pocket Garden, a plant-watering app. Agent replies are scripted.

{{labs}}

## Try a canvas in your browser

Move things around and edit a list. Reload to start over. To keep a canvas, download the files and send the setup prompt to [your AI agent](/docs/build-with-agents).

{{canvases}}

## Pages and lists only

{{plain-canvases}}

## Prompts for your agent

Open a new canvas in dohc, paste a prompt into [your agent](/docs/build-with-agents) and answer its questions to build one around how you work.

### Plan a group trip

Track who's coming, what's booked and who owes what.

```text
Plan a group trip with me on a dohc canvas.

Ask me what you need first. Don't guess on dates or money:
- Where we're going, the dates, who's confirmed and who's still deciding, plus anyone arriving late or leaving early.
- How we split costs (evenly across everyone going, by nights stayed, or per expense) and whether deposits are tracked separately.
- What's already booked with hard times versus still an idea, and who paid for what so far.
- First-day logistics: check-in window, who grabs the keys, how people get there, and where we meet.

Once that's clear, put these on the canvas:
- A Guests table (RSVP status, arrival and departure, deposit paid).
- An Itinerary calendar separating booked items from ideas.
- An Expenses table (what, who paid, amount, and who shares it if it isn't everyone).
- A small Trip planner app connected to Guests and Expenses that calculates each person's share, shows who owes whom, and lets me tick off deposits directly.
- A Trip plan note with arrival-day logistics, a packing list, and the split rules we agreed on so date changes don't start an argument later.
```

### Move house

Keep pre-move deadlines, moving-day timings and box contents in one place.

```text
I'm moving house and want a dohc canvas to run the move: pre-move admin, boxes, and moving day itself.

Work backwards from moving day and ask me about the bottlenecks people forget. Find out whether I have overlap between the old and new places or a same-day key handover, what time keys happen, and what slips if handover runs late. Ask whether I'm hiring movers or renting a van, who's helping and who owns what, and what building rules apply (lift bookings, loading bays, parking permits, narrow stairs). Pull out the lead-time admin (broadband transfer, utilities, final meter readings at both places, address changes, end-of-tenancy clean), what stays with me instead of going in the van (documents, chargers, tools, kettle, first-night bedding), and how I'm numbering boxes.

Once you have the details, lay out the canvas with:
- One Jobs list placed twice: a board by status and a calendar by due date, with owner and deadline, pre-filled with the lead-time admin and handover tasks from our chat.
- A Boxes table with box number, contents, room, fragile, and unpacked, ready to fill in as I pack.
- A Moving day note with the hour-by-hour schedule, what stays out of the van, which box gets opened first, and what shifts if keys or the van run late.
```

### Track job applications

Put every application, follow-up date, contact and interview note side by side.

```text
Turn my job search into a working dohc canvas. If my resume or any role notes are already in dohc, read those first.

Ask me before creating anything. Find out what roles, locations, and dealbreakers I'm filtering for, where I've already applied or have interviews lined up, and who I know at any of those companies (referrals, former teammates, recruiters, and how we met). Ask how long I wait before following up on a quiet application, and whether any upcoming rounds have prep deadlines like a portfolio review or take-home. Pull three or four real projects or hard tradeoffs from my past work into concrete interview stories, along with the questions I actually want answered about a team before saying yes.

Put one Applications list on the canvas in two views: a stage board (Saved, Applied, Interview, Offer) and a calendar of next steps so every live role has a dated follow-up or interview. Add a People table for contacts and context, and an Interview prep note built around my next upcoming round with my stories, questions to ask them, and my follow-up rule.
```

### Run a small shop

Track orders, stock counts and low-inventory restocks from one canvas.

```text
Build a small-shop setup on a dohc canvas: stock, orders, and a quick way to see what needs restocking. Reuse any catalog or inventory sheet already in dohc.

First, ask how the shop actually runs:
- What I sell (including variants like sizes or editions), prices, current counts, and what number means it's time to restock.
- When stock gets deducted (when an order comes in or when it's packed) and whether I restock in fixed batch sizes.
- My order stages from new to fulfilled, and whether I also sell in person at markets or fairs (plus the gear and stock prep that takes).

Then set up a Stock table (item, price, on hand, reorder point) and an Orders board grouped by stage, storing the actual amount paid on each order so future price changes don't rewrite past sales. Add a small Sales dashboard app using both lists that shows total sales, best sellers, and anything at or below its reorder point, with a quick restock button matching my batch size that updates Stock directly. Beside it, put a short note with my stock-counting rule and any upcoming market or shipping checklist.
```

### Plan your posts

Schedule posts across channels and see what's actually ready to publish.

```text
Help me build a content calendar on a dohc canvas that shows what's actually ready to publish, not just wishful dates. Build on any drafts or idea notes I already have in dohc.

Before putting anything on the canvas, ask what I make, which channels I post to, and a realistic pace for the next four weeks. Then dig into where drafts usually stall: what "ready" actually requires on each channel (photos, edits, thumbnails, links), which upcoming dates are locked to a launch or newsletter day versus safe to slide, and whether one piece of work gets adapted across channels.

Put one Posts list on the canvas as both a calendar by date and a board by status (Idea, Draft, Ready, Posted), keeping undated ideas off the calendar until they have a slot. Beside it, add an Ideas note with rough topics, my pre-publish checklist, and which slots can move when a week gets tight.
```

### Seat dinner guests

Map out the table, swap seats without rewriting the guest list and keep host notes private.

```text
I'm hosting dinner and want a seating plan in dohc that stays in sync with the guest list.

Find out from me first:
- Headcount, table layout (one table or several, seat count, numbered or named spots), and whether I'm assigning every seat or letting guests claim open ones.
- Who's confirmed versus still a maybe, and the real seating rules: couples, kids, accessibility, or people who shouldn't sit next to each other.
- Dietary needs, allergies, or anything specific guests are bringing.
- Host-only reminders, course timing, or surprises that shouldn't show up on anything a guest might see.

Build a Guest list table with seats, names, and whatever RSVP or dietary columns we need, plus a small Seating plan app backed by that list showing the actual table layout so assigning, swapping, or clearing a seat updates Guest list immediately. Include a clean guest-only view (just names and seats, or open seats if guests are picking) with none of my private notes, and put my timing reminders, seating rules, and surprises in a separate Host note.
```

### Coordinate coding agents

Split a feature across agents with clear interfaces, blockers and sign-off checks.

```text
Set up a dohc canvas to coordinate a feature build across multiple coding agents. Don't edit repository code or launch other agents; this is just the spec, split, and handoff board.

1. Check dohc for any existing spec, task list, or notes first.
2. Nail down the boundaries with me before building:
   - What we're shipping, what's explicitly out of scope, and any hard constraints (performance, migrations, compatibility).
   - Which agents or threads own which slices, and where they touch shared files, schemas, or APIs.
   - Which work blocks which: specifically, what concrete artifact (schema, sample payload, commit, passing test) has to exist before the next agent connects its side.
   - What each agent verifies on its own versus what I'm testing or signing off on myself.
3. Build on the canvas:
   - A Spec note with the goal, non-goals, shared interfaces, and exact handoff conditions.
   - A Tasks board tracking each slice's owner, status, blocker, and verification check, plus a Feedback or backlog list if we're parking follow-ups out of scope.
   - If there are multiple milestones or several parallel slices, a small progress or triage view on top of the task list so I can see what's unblocked, what's waiting on a handoff, and what needs my sign-off.
```

### Review agent work

Separate what's proven from what still needs a live check before you sign off.

```text
I have agent work to review and want a dohc canvas for tracking evidence and open calls. Leave the code alone, and read any brief or links already in dohc first.

The core rule: separate what an agent claimed, what a test or source actually proves, and what someone tried live. Never mark an item checked from a summary alone, and leave check dates blank until verified.

Ask me:
- What I'm reviewing (PRs, branches, demos, or agent outputs) and what decision I need to make at the end (merge, ship, pick one to demo, send back).
- What counts as proof for each item (reading code or tests, running a command, trying a flow myself) and what I won't take an agent's word for.
- What's already been checked and how, what's still open, and what invalidates a prior check (like a new push to the branch).
- Whether another agent or teammate will pick up remaining checks after this session.

Put two things on the canvas: a Review list with status (To check, Needs decision, Checked), source link, what the evidence proves, open question, and date checked; and a Brief note stating the decision I'm making, what passes, when to recheck after changes, and what stays my call.
```

### Make a canvas for me

Start from whatever you're juggling right now and design the setup together.

```text
I don't know what canvas I need yet; help me figure it out. Look at what's already in my dohc workspace first. If it's empty, start by asking what's on my plate this week.

Dig into the real job instead of reaching for a generic template. Ask about a project or recurring task where context is scattered or I keep re-reading old notes to remember where I left off. Walk through the last time I sat down to work on it: what I had to look up, what changed, what I wished was side by side on screen, and what actually counts as moving something to the next stage. Check for hard deadlines, other people who need to review or pick something, and whether any repetitive step (rating, comparing, counting, picking) actually earns a small app. Don't invent an app if a note and a list are better.

Before building, pitch the simplest canvas that fits (which notes, which lists as a table, board, or calendar, and any small app) and wait for my go-ahead. When you build it, fill it with my real work rather than placeholders, and leave a short note on how to pick it back up next time.
```

## Example apps

Pick an app to use on your own canvas. Check its code and the access it requests before you approve it. Apps can send data they read over the internet.

{{apps}}

## More apps on GitHub

- [Trip poll](https://github.com/dohchq/dohc/tree/main/examples/trip-poll) lets friends vote on where to go.
- [Tournament](https://github.com/dohchq/dohc/tree/main/examples/tournament) tracks brackets and scores.
- [Stock orders](https://github.com/dohchq/dohc/tree/main/examples/stock-orders) checks stock as orders come in.
- [HexClash](https://github.com/dohchq/dohc/tree/main/examples/hex-tactics) is a turn-based game for two.
- [Personal control tower](https://github.com/dohchq/dohc/tree/main/examples/personal-control-tower) shows workouts and expenses together.
