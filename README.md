# suckafree.org

Website for Sucka Free Collective, an SF born & raised artist collective and warehouse in the Bayview.

| Path | What it is |
| --- | --- |
| `public/` | The site: `index.html` and the `img/` folder. Pages are views inside `index.html`, switched by the URL hash, e.g. `suckafree.org/#events`. |
| `public/brand/` | Unlisted page at `suckafree.org/brand`: brand archetypes and voice. Not in the nav, and tells search engines not to index it. Its styles are copied from `index.html`. |
| `public/biz-modeling/` | Unlisted page at `suckafree.org/biz-modeling`: the Art Gym Quick Model, an interactive membership and staffing model for the core team. Not in the nav, and tells search engines not to index it. Numbers people change stay in their own browser tab. |
| `src/worker.js` | The small backend: email sign-ups (`POST /api/signup`), Starter, member and work trade sign-ups (`POST /api/join`), the Starter goal count (`GET /api/founding`), spots left (`GET /api/spots`) and the password-protected admin (`/admin`). |
| `google-sheet/Code.gs` | Apps Script that copies each new sign-up into the collective's Google Sheet. |
| `wrangler.jsonc` | Cloudflare settings. |

Cloudflare is connected to this repository: every push to `main` goes live in about a minute.

## Email sign-ups

The footer form (name, email, skills, membership interest) and the lavender banner (email only) both post to `/api/signup`. Each sign-up is saved in a Cloudflare D1 database (`suckafree-signups`, created automatically on deploy). Duplicates are ignored, and a hidden field catches simple bots.

- **See the list:** `https://suckafree.org/admin`. Any username, with the `ADMIN_PASSWORD` password. You can download a CSV, remove someone, or resend rows that didn't reach the sheet.
- **Google Sheet copy:** new sign-ups are added to a **Website Sign-ups** tab in the collective's Warehouse Project spreadsheet, using the People tab's column names (Name, Email, Status, Skills). Status is *Interested* if they ticked membership, otherwise *Lead*.

### Secrets

Set in Cloudflare: Workers & Pages > suckafree-site > Settings > Variables and Secrets. Use type **Secret** for all three.

| Name | Value |
| --- | --- |
| `ADMIN_PASSWORD` | Password for `/admin`. |
| `SHEET_SECRET` | Any long random string. Must match `SECRET` in `Code.gs`. |
| `SHEET_WEBHOOK_URL` | The Apps Script **Web app** URL. |

### Google Sheet setup

1. Open the spreadsheet > Extensions > Apps Script. Replace the contents of `Code.gs` with `google-sheet/Code.gs` from this repository.
2. Set `SECRET` at the top to the same value as `SHEET_SECRET`.
3. Deploy > New deployment > type **Web app**. Execute as **Me**, who has access **Anyone**. Deploy and allow access.
4. Copy the Web app URL into the `SHEET_WEBHOOK_URL` secret in Cloudflare.

Sign-ups made before the sheet was connected can be sent with **Send missing to the sheet** on `/admin`.

## Membership and the Starters drive

The Membership page frames the art gym ("Help us launch an art gym in SF") and lists the ways in, in this order:

| Level | Price | What you get |
| --- | --- | --- |
| Day pass | $25 a day | Any staffed open-studio day, shared tools you've had a passport session on, co-working, classes at the drop-in price. Paid at the front desk (or `PAY_LINKS.daypass`), not a sign-up. |
| Starter | from $5 a month | Give monthly without a membership. Member class rate, 15% off events, early invites, a vote each season, and the founders perks (founders wall, founders party, seasonal snail mail art, a thank-you print at $100+). Signs up on the **Support** page. |
| Open Studio | $75 a month | Every staffed open-studio hour, shared tools after a passport session, co-working, 1 class and 1 guest pass a month. |
| Keyholder | $200 a month | Everything in Open Studio, plus your own key (any hour), a storage shelf, first pick on print and music room time, 4 classes and 2 guest passes a month. Limited; meet in person first. |
| Work trade | $0 | 4 hours a week at the front desk in exchange for an Open Studio membership. Limited; people apply. |
| Partner Org | $200 a month (team to confirm; was $150) | Meeting room hours each month, the community rate on rentals, listed as a community partner. |

Also on the page: the community rate (25% of Open Studio and Keyholder spots at 40% off, no proof of income asked; a box on the form), classes ($45 drop-in, $30 member rate) and staffed open hours (Wed–Fri 4–10 pm, Sat–Sun 11 am–7 pm; Mondays for rentals, Tuesdays closed).

**Changing prices:** every price, class count, guest pass count, the community rate and the open hours live in `MEMBERSHIP` at the top of the main script in `public/index.html`. Change them there and the cards, the form and the amounts sent to `/admin` follow. Payment links go in `PAY_LINKS` right below it (keys `daypass`, `starter`, `openstudio`, `keyholder`, `partner`). With a link set, people get a "Set up my payment" button after signing up; without one, the page says the crew will email them a link. Community-rate sign-ups always get an email instead.

**Old level names:** Day Tripper is now Open Studio, Night Owl is Keyholder, and Founding Community Supporter (and the older Rider) is Starter. People who signed up under the old names keep their saved level (`daytripper`, `nightowl`, `rider`, `pwyc`) in the database; `/admin`, the CSV and the sheet show them under the new names, and they count toward the new levels' spots.

**The join form** has three tabs: Become a member (Open Studio, Keyholder, Partner Org), Give monthly (Starter) and Work trade (apply). The Membership page shows the member and work trade tabs; the Support page shows only Give monthly. Sign-ups are saved in the `members` table, added to the email list, and copied to the **Founding Members** tab in the sheet with the new level names plus **Waitlist** and **Community rate** columns.

**The goal bar** adds up the monthly gifts of Starters not marked cancelled, plus `FOUNDING_OFFSET_MONTHLY` (dollars) and `FOUNDING_OFFSET` (people) for anyone who gave offline. `FOUNDING_GOAL_MONTHLY` changes the goal (default 3000). Memberships don't count toward it.

On `/admin`, set each person's status to **paying** once their payment is set up, or **cancelled** to take them off the counts. **Add a member by hand** (above the members table) is for people who joined in person.

### The campaign and the Art Gym page

**Home page** leads with the campaign to open the art gym, in this order:
- the campaign band, with the **Count me in** form and a count of people in
- **Open now** (rent the space, host a workshop, studios and music room with spots left, book the bus, events)
- the welcome, and What we're building (with the art gym prices)
- **What opening takes** (six needs, no dollar amounts)
- **Ways to give** (any amount to $500, plus "Lead gifts: let's talk")
- the proof, next stops, press and Instagram

The Starter drive ($3,000 a month) lives on the Support and Membership pages.

**Art Gym page** (`#art-gym`), reached from the home page, the hero and the Membership page:
- how it works: intro class, open hours, storage, show and sell
- the four starter spaces: printmaking, music recording, open studio, living room, each with the class that unlocks it
- open hours (from `MEMBERSHIP.hours`)
- memberships with storage, with spots left
- classes
- the shop and events
- a closing ask

**Count me in** saves to the email list with source `art-gym`, and what people tick goes in the skills field (for example "Art gym: printmaking, selling my work"). It shows up in `/admin`, the CSV and the sheet like any other sign-up.

**Money raised and the founders wall.** Every one-time gift gets added on `/admin` under **Campaign gifts**:
- **What the crew enters:** date, the giver's name and email (both private), amount, how they gave, and private notes.
- **How they're listed:** their name, first name and last initial, Anonymous, or something else like "The Lee family". Ask each giver how they want to be listed.
- **What's public:** the listed name, the amount (unless "Show the amount" is unticked) and an optional message.

What the site shows:
- **Campaign band:** the total raised, the number of givers and the three newest gifts.
- **The founders wall:** a section under the campaign band with every gift on the wall and the top three. It stays hidden until there's a gift.
- **Take off the wall:** a gift taken off still counts toward the total.
- **Downloads:** `/admin/gifts.csv` has everything, private fields included.

**The give form.** Every "Give" button opens a short form. The giver picks an amount, gives their name and email, chooses how to be listed (their name, first name and last initial, Anonymous, or something else), whether to show the amount, and an optional note. A live preview shows their card on the wall. The gift is saved as **waiting for payment** (`POST /api/give`) and doesn't count yet.
- **With `CAMPAIGN_GIVE_URL` set:** the giver is sent to that page to pay.
- **Without it:** the form says the crew will email a way to pay.

On `/admin`, gifts waiting for payment are listed first. Press **Mark received** when the money shows up, or delete the gift if it never does.

**Payment processor hook (mock).** `POST /api/gift-received` is off until `GIFT_WEBHOOK_SECRET` is set (a Cloudflare **Secret**).
- **The call:** the processor sends `Authorization: Bearer <secret>` and JSON like `{"amount": 75, "email": "rosa@example.com", "name": "Rosa Martinez", "ref": "processor-payment-id"}`.
- **A match:** it marks the newest waiting gift with that email and amount as received, keeping how they asked to be listed.
- **No match:** it adds the gift as Anonymous.
- **Repeats:** a `ref` it has already seen is ignored.

Real processors each have their own payload and signature, so once the team picks one, it needs a small adapter in front of this.

`GET /api/campaign` returns the count, the money and the public wall (`raised`, `givers`, `recent`, `top`; never names or emails). Set these in Cloudflare (type **Text**):

| Variable | Starting value | What it is |
| --- | --- | --- |
| `CAMPAIGN_INTEREST_OFFSET` | blank | People who signed up on paper, added to the count. |
| `CAMPAIGN_GOAL` | blank | Whole dollars. Blank shows only the total raised (once there's a gift); set it to add the progress bar. |
| `CAMPAIGN_RAISED` | blank | Dollars given that aren't entered as gifts (an older total, or gifts kept off the list entirely). Added to the total. |
| `CAMPAIGN_GIVERS_OFFSET` | blank | Givers not entered as gifts, added to the giver count. |
| `CAMPAIGN_END` | blank | Last day, `YYYY-MM-DD`. Adds a days-left count under the dollar bar. |
| `CAMPAIGN_GIVE_URL` | blank | The SOMArts (or processor) giving page, must start with `https://`. After the give form, people are sent here to pay. Blank: the form tells them the crew will email a way to pay. |
| `GIFT_WEBHOOK_SECRET` | blank (Secret) | Turns on `/api/gift-received` for a payment processor. |

### Spots left

The Membership page shows a "Spots open right now" line and an "X of Y open" badge on each capped level; The Space page shows the same for studios and music room shares. When a level is full its buttons switch to "Join the waitlist", and new sign-ups for it are saved with status **waitlist** (they don't take a spot). When a spot opens, change their status on `/admin` to **signed up**. `/admin` shows all the counts at the top. The numbers come from `GET /api/spots`.

Set these in Cloudflare (Workers & Pages > suckafree-site > Settings > Variables and Secrets, type **Text**). Leave a cap blank to hide that count.

| Variable | Starting value | What it is |
| --- | --- | --- |
| `OPEN_STUDIO_SPOTS` | 60 | Open Studio cap. The floor serves roughly 60–100 members over 34 staffed hours. |
| `KEY_SPOTS` | 15 | Keyholder cap. Keyholder storage fits about 15–20. |
| `WORKTRADE_SPOTS` | 4 | Work trade cap. |
| `STUDIO_SHARED_SPOTS` | 8 | Shared studios (from grant applications; check against the floor plan). |
| `STUDIO_PRIVATE_SPOTS` | 3 | Private studios (same). |
| `MUSIC_ROOM_SPOTS` | 4 | Music room projects. |
| `STUDIO_SHARED_TAKEN`, `STUDIO_PRIVATE_TAKEN`, `MUSIC_ROOM_TAKEN` | 0, 0, 3 | Studio renters and music projects aren't in `/admin`, so type how many are taken. |
| `OPEN_STUDIO_TAKEN_OFFSET`, `KEY_TAKEN_OFFSET`, `WORKTRADE_TAKEN_OFFSET` | blank | People who joined offline and aren't in `/admin`, added to the spots taken. (Or use Add a member by hand.) |

Open Studio, Keyholder and Work trade spots taken = people in `/admin` at that level marked **signed up** or **paying**, plus the offset. Keyholders and work-traders don't count against the Open Studio cap.

After pulling this version, update the Apps Script: paste the new `google-sheet/Code.gs` and use Deploy > Manage deployments > Edit > New version. It adds the two new columns to the Founding Members tab.

### Open questions for the team

- **Work trade and California law.** Trading front desk hours for a membership can count as paid work in California (minimum wage, payroll, workers' comp). Check with SOMArts before taking applications. This stays off the public page.
- Partner Org: $200 (new model) or $150 (old page)?
- Staffed open hours: confirm Wed–Fri 4–10 pm, Sat–Sun 11 am–7 pm before selling Open Studio.
- The $3,000 Starter goal no longer ties to 415 Day. Is there a new date?
- Studio counts (8 shared, 3 private) come from grant applications and may not match the current floor plan.
- Work trade applicants count as taking a spot as soon as they apply. Set them to **waitlist** or **cancelled** if you don't take them on.

## Welcome video

The home page has a "Welcome to the warehouse" spot (`#welcome-video` in `public/index.html`). Put a YouTube or Vimeo link in its `data-src` attribute and it plays there. A short `.mp4` saved in `public/` also works (e.g. `data-src="welcome.mp4"`), but Cloudflare caps each file at 25 MiB, so anything longer belongs on YouTube or Vimeo.

## Not connected yet

The rental and contact forms still show a preview message instead of sending. Membership dues and day passes need payment links (see `PAY_LINKS` above).
