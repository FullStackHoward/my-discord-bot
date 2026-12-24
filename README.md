# Vice Community Bot

A Discord bot that manages member verification and cross-server access across the Vice Community servers. Built with [discord.js](https://discord.js.org/).

Vice Arcade is not part of this bot. The Vice Arcade bot, its own program logged in as the Vice Arcade application, lives in the vice-arcade repo.

The Minecraft Realm post (the pinned "how to join the Realm" message, managed in Django admin) is not part of this bot either. It moved to ViceCraft Bot, in the vicecraft-bot repo, on 2026-12-03.

---

## Servers

The bot is configured for two Discord servers:

- **Vice Gamers** — 25+ gaming community
- **Vice Creators** — 25+ creative community for artists, developers, musicians, and writers

People apply on https://vicegamers.com/apply/ and https://vicecreators.com/apply/, then join
the server and wait in its waiting room (see "Applications"). The old Application Server and
its code are gone.

---

## Current Features

### Member Verification

Staff members can manually verify a user using the `!verify` command. Once verified, the user receives the designated verified role for that server, granting them access to the full community.

**Usage:**
```
!verify @username
```

**Who can use this command:**
- Users listed as staff by user ID in the server config
- Users with a designated staff role in the server config

---

### Auto-Verification Across Servers

When a verified member joins a second Vice Community server, the bot automatically grants them the verified role without requiring manual staff action.

If a verified member of Vice Gamers joins Vice Creators (or vice versa), they are automatically verified in the new server based on their existing status.

---

### Welcome DMs

When a member is auto-verified, the bot sends them a brief direct message confirming it.

---

## Planned Features

### Discord Event Sync with Django Backend

The bot will sync scheduled events from both the Vice Gamers and Vice Creators Discord servers to a shared Django REST API backend. This allows both community websites to display live event calendars without manual data entry.

**How it will work:**

- When a scheduled event is created in either Discord server, the bot detects which server it came from and tags it with the correct community
- The event is saved to the Django database and immediately available via the API
- The corresponding website fetches and displays the event automatically

**Sync is one-way from Discord to the API by default.** Events created directly in Discord are the source of truth.

---

### Django Admin to Discord Event Creation

Staff will also be able to create events directly from the Django admin panel. When creating an event, staff can choose which Discord server to post it to. The bot will create the scheduled event in Discord automatically, keeping both the website and Discord in sync from a single action.

---

### Community Tagging

Every event is tagged by community at the point of creation:

- Events from the Vice Gamers server only appear on ViceGamers.com
- Events from the Vice Creators server only appear on ViceCreators.com

---

## Setup

### Requirements

- Node.js 18+
- npm
- A Discord bot token with the following Privileged Gateway Intents enabled:
  - Server Members Intent
  - Message Content Intent

### Installation

```bash
git clone https://github.com/yourusername/vice-community-bot.git
cd vice-community-bot
npm install
```

### Environment Variables

Create a `.env` file at `~/.config/vice-verify-bot/.env`, in the home folder of the user the bot runs as. It is the only file read; a `.env` in the project folder is ignored:

```
BOT_TOKEN=your-bot-token-here

# Vice Gamers
VG_GUILD_ID=
VG_EVENT_CHANNEL=
VG_VERIFIED_ROLE=
VG_STAFF_ROLE_1=
VG_STAFF_ROLE_2=
VG_STAFF_USER_1=
VG_STAFF_USER_2=

# Vice Creators
VC_GUILD_ID=
VC_EVENT_CHANNEL=
VC_VERIFIED_ROLE=
VC_STAFF_ROLE_1=
VC_STAFF_ROLE_2=
VC_STAFF_USER_1=
VC_STAFF_USER_2=

# Subscription tier roles (Vicer+, Vicer++, Super Vicer). Per server, not synced between
# servers. They identify subscribers for the Active/Inactive exemption and /purge.
VG_TIER_VICER_PLUS=
VG_TIER_VICER_PLUS_PLUS=
VG_TIER_SUPER_VICER=
VC_TIER_VICER_PLUS=
VC_TIER_VICER_PLUS_PLUS=
VC_TIER_SUPER_VICER=

# Bot log channels
VG_LOG_CHANNEL=
VC_LOG_CHANNEL=

# Vice Radar (squad matching)
# A server only runs Vice Radar if BOTH of its first two entries are filled in.
# Leave that pair blank to keep Radar off in that server.
VG_RADAR_ROLE=
VG_RADAR_CHANNEL=
VC_RADAR_ROLE=
VC_RADAR_CHANNEL=
# Optional. Where the public callout and the weekly digest are posted. The radar
# channel also carries the group-chat threads a Radar DM can open and the
# closed-DM notice for event RSVPs, so pointing the loud post at a busy channel
# like #chat is a separate setting rather than a repoint of the one above. Leave
# blank and everything stays in the radar channel, as before.
VG_RADAR_CALLOUT_CHANNEL=
VC_RADAR_CALLOUT_CHANNEL=
# Games that never earn a Radar DM, comma separated, matched case-insensitively.
# Defaults to Wordle. Discord Activities are played inside Discord with whoever
# is already there, so a DM saying to go and find a squad for one is noise.
# Public callouts and the board headcount still count them. Set it to empty to
# exclude nothing.
RADAR_DM_IGNORED_GAMES=Wordle
# Launch seed for the Radar DM allowlist, comma separated, for example
# Fortnite,Battlefield 6,Minecraft. Radar only DMs about allowed games. The seed
# is applied on every load and only fills in undecided games: it never overrides
# an Allow or Block already made with /radar-dm-games. Names must match what
# Discord reports; case and spacing do not matter. Set it before the first
# deploy, since every game not seeded stops DMing until it is allowed.
RADAR_DM_ALLOWED_GAMES=
# Post a review card (Allow DMs / Block DMs) to the bot log channel the first
# time an undecided game reaches 2 players. Default true; false leaves review to
# /radar-dm-games review.
RADAR_DM_REVIEW_CARDS=true
# Optional. Overrides where the allowlist state file lives. Defaults to
# radar-dm-games-state.json next to index.js.
RADAR_DM_GAMES_STATE_PATH=
# Weekly top 5 games digest. Off until the api.vicers.net endpoint exists: results
# still queue locally either way, so turning it on later loses nothing and leaving
# it off avoids retrying against a 404. Everything else about the digest needs no
# configuration.
RADAR_DIGEST_API_ENABLED=false

# Activity roles (Active / Inactive labeling and /purge)
# A server only labels activity if BOTH of its entries are filled in.
# Leave a pair blank to keep activity labeling off in that server.
VG_ACTIVE_ROLE=
VG_INACTIVE_ROLE=
VC_ACTIVE_ROLE=
VC_INACTIVE_ROLE=

# Ghost role (joined and barely showed up). Needs BOTH IDs, and the four roles above.
# Leave blank to keep the Ghost label off.
VG_GHOST_ROLE=
VC_GHOST_ROLE=
# Must be the literal string "true" before anyone is labeled Ghost. With the IDs set and
# this false, the bot records, scans history and reports who would be a Ghost.
GHOST_ROLES_ENABLED=false
# Days since joining before someone can be a Ghost.
GHOST_THRESHOLD_DAYS=30
# The highest message count that still reads as a Ghost. 0 is allowed.
GHOST_MAX_MESSAGES=1

# Activity tuning. All optional; the defaults shown are used when unset.
# ACTIVITY_ROLES_ENABLED must be the literal string "true" before any role is applied.
ACTIVITY_ROLES_ENABLED=false
ACTIVITY_THRESHOLD_DAYS=30
ACTIVITY_NEW_MEMBER_GRACE_DAYS=14
ACTIVITY_VOICE_MIN_MINUTES=5
ACTIVITY_LOG_INDIVIDUAL_MAX=10
ACTIVITY_IGNORED_CHANNELS=
# Optional. Where the /purge DM sends people to apply again. Leave it blank so each
# server uses its own application page (see "Purge"). A value here is used for
# both servers.
PURGE_REAPPLY_URL=

# Activity exception roles. Holding any of these exempts a member from activity labeling
# entirely, like staff. All optional; each role belongs to exactly one server and is only
# matched in that server.
VG_EVENT_COORDINATOR_ROLE=
VG_RECRUITER_ROLE=
VG_CONTRIBUTOR_ROLE=
VG_CREATOR_ROLE=
VC_STAR_ARTIST_ROLE=
VC_STAR_DEV_ROLE=
VC_STAR_MUSICIAN_ROLE=
VC_STAR_CONTENT_CREATOR_ROLE=
VC_STAR_WRITER_ROLE=
VC_GAMER_ROLE=

# Gamer ID forum cleanup (Vice Gamers only). Off entirely if the forum is unset.
# VG_GAMER_ID_CHANNEL is accepted as an alias for VG_GAMER_ID_FORUM.
VG_GAMER_ID_FORUM=

# Introductions forum cleanup. Each server opts in by setting its forum; blank keeps it
# off there. VG_INTRODUCTIONS_CHANNEL / VC_INTRODUCTIONS_CHANNEL are accepted as aliases.
VG_INTRODUCTIONS_FORUM=
VC_INTRODUCTIONS_FORUM=

# Member of the Week. A server runs it only if BOTH its role and channel are set.
VG_MOTW_ROLE=
VG_MOTW_CHANNEL=
VC_MOTW_ROLE=
VC_MOTW_CHANNEL=
# Must be exactly "true" to post and move the role. Until then it counts messages and
# writes a staff-log rehearsal each Monday instead.
MOTW_ENABLED=
# Optional, comma separated. Not counted, in addition to ACTIVITY_IGNORED_CHANNELS.
MOTW_IGNORED_CHANNELS=

# Question of the Day and Would You Rather. Optional channels: blank uses that server's
# Member of the Week channel. A server runs it when either resolves.
VG_QOTD_CHANNEL=
VC_QOTD_CHANNEL=
# Must be exactly "true" to post. Until then each slot writes a staff-log rehearsal.
QOTD_ENABLED=
# Optional, Eastern clock (LOBBY_TZ), both servers. Defaults: 10:00 AM and 6:00 PM.
QOTD_HOUR=10
QOTD_MINUTE=0
WYR_HOUR=18
WYR_MINUTE=0

# LFG lobbies. A server runs them only when its LFG channel is set; with it blank the
# whole feature is dormant and registers no commands.
VG_LFG_CHANNEL=
# Listed first in the "where are you playing" picker. No longer a silent fallback: the
# host always chooses, and In-game is always an option.
VG_LFG_DEFAULT_VOICE=
VC_LFG_CHANNEL=
VC_LFG_DEFAULT_VOICE=

# LFG tuning. All optional; defaults shown.
LOBBY_TZ=America/New_York
LOBBY_BOARD_POST_HOUR=17
LOBBY_DEFAULT_SEATS=4
LOBBY_MAX_OPEN_PER_HOST=3
LOBBY_MAX_OPEN_TOTAL=30
LOBBY_MAX_DAYS_AHEAD=14
LOBBY_MIN_LEAD_MINUTES=10
LOBBY_REMINDER_MINUTES=60

# Holidays count as weekend days for the time lists and availability matching. Set to
# "false" for weekends only. LOBBY_FREE_DAYS_FILE moves the editable file (see LFG below).
LOBBY_FREE_DAYS_ENABLED=true
LOBBY_FREE_DAYS_FILE=data/lfg-free-days.json

# The LFG channel backstop. Must be exactly "true" to delete non-command posts there.
# Discord permissions do the real enforcement; this catches what gets through.
LOBBY_CHANNEL_GUARD_ENABLED=false
LOBBY_CHANNEL_REMINDER_COOLDOWN_MINUTES=10
LOBBY_NOW_EXPIRY_MINUTES=45
LOBBY_SHOW_MIN_MINUTES=10
LOBBY_RETENTION_DAYS=90
LOBBY_CARD_CLEANUP_HOURS=24
# How long a cancelled or expired card lingers. Much shorter, since it never ran.
LOBBY_DEAD_CARD_CLEANUP_MINUTES=10
LOBBY_NUDGE_DAILY_CAP=2
LOBBY_NEWCOMER_PROMPT_HOURS=24
LOBBY_GAME_MIN_SUBMITTERS=2
LOBBY_GAME_PRUNE_DAYS=60
LOBBY_BOARD_RADAR_MIN=2
LOBBY_BOARD_DEBOUNCE_SECONDS=15
LOBBY_SERIES_LEAD_HOURS=72

# Applications sent on the websites. The same value as in the API's own .env, and not
# BOT_API_SECRET, which is also needed. Leave it out to keep the feature off.
APPLICATIONS_BOT_SECRET=

# Reference only, not read by the reconciliation logic
VG_WAITING_ROOM_CHANNEL=
VC_WAITING_ROOM_CHANNEL=
```

Never commit the `.env` file to version control.

### Running the Bot

**Development:**
```bash
node index.js
```

**Production (PM2):**
```bash
pm2 start index.js --name vice-verify-bot
pm2 save
```

### Event Channel Auto-Posting

The bot automatically mirrors active scheduled events into each server's dedicated events channel and removes the post once the event is completed, canceled, or deleted.

Make sure the bot has `Send Messages` and `Read Message History` permission in each events channel.

### Applications

People apply on ViceGamers.com and ViceCreators.com, and the Vicers API keeps the applications. `lib/applications/` is the bot's link to them. It posts applications for members to vote on, and gives staff Approve, Deny and Needs info buttons. It is off until `APPLICATIONS_BOT_SECRET` is set, and posts nothing in a community until that community's applications forum is set in admin. The rules both sides keep are in the API repository, `applications/README.md`, "For the bot".

- **Settings** (channels, roles, hours, switches) are edited in Django admin and read every minute. Through an outage the last good copy is used, but reminders and removals count as off once it is 10 minutes old. At startup the PM2 log says what was read and whether the API accepts the secret.
- **Updates to the API** are saved to disk before they are sent and stay there until the API has answered, through outages and restarts. Updates about one person go in order; one that keeps failing holds up only that person's. Staff are told when the API refuses one, and when any has waited 15 minutes (at most once an hour).
- **Reading while updates are on their way:** `listApplications` marks an application `stale` when something just reported about that person may not be in it yet. Leave those for the next read.
- **An answer that is not clearly the API's counts as unknown**, never as "has not applied".
- **What applicants wrote** goes through `safeText` and is sent with `NO_MENTIONS`, so it cannot ping anybody, link anywhere or change how a message looks.

**Application posts.** Every 30 seconds the bot reads the open applications. An applicant in the server gets one post in the applications forum, which only verified members and staff should be able to see:

- A summary, kept up to date: who, when they applied, joined and were posted, the status, and the vote count. The thread name ends in the application number, which is how a post made just before a restart is found again instead of posted twice.
- Flags, most serious first, and the answers. Answers too long for one message continue in the next.
- ✅ and ❌, added by the bot. Only verified members and staff count, once each, super reactions included, and someone with both counts as neither. Votes advise; staff decide. Counts are redone after a reaction, every 10 minutes and after a restart.
- Flags for staff only, such as a denial in the other community, go to the staff log with a link, never on the post.
- The referrer named in "Which member referred you?" is looked up among verified members and staff by username, display name and nickname. No match or several matches is a flag.
- An applicant who already has the verified role before being posted is not posted: their application is closed as waived. Once posted, the role is not taken as a reason, since staff may have just approved them.
- Once an application closes, the post says how (never the reason or staff note), loses its buttons, and is locked and archived. It is deleted when the API says so: some days after the decision, or at once if the answers were erased.

**Staff buttons.** On each open post. Anyone can see them; only staff (the bot's staff list, or the staff roles in admin) can use them, checked on every press. Every decision goes to the API first, so one someone else already made, or an application the applicant withdrew, is never acted on: staff are told instead. If the API is slow, the bot goes ahead after 8 seconds and the decision is sent when it answers.

- **Approve** asks to confirm, then records the decision with the vote count and gives the verified role through the same path as `/verify`, which also verifies them in the other server they are in. The API closes their application in the other community. They get a welcome DM if their DMs are open, and a welcome in the main chat. Refused for someone not in the server, and refused before anything is recorded if the bot cannot give the role.
- **Deny** opens a form with an optional reason, which the applicant sees, and an optional staff note, which only staff see. The decision is recorded, they are told by DM (with the reason and the link to apply again), then they are removed from the server: a kick, never a ban, so they can rejoin. `lib/applications/removal.js` is the only place the feature removes anyone, and a test checks it. The staff log gets the details.
- **Needs info** opens a form for a question, which the applicant sees and answers on their application page. They are pinged in the apply channel (or sent a DM if that is not set), without the question. Their answer is added to the post and the staff log.
- Someone already verified cannot be approved or denied: their application is closed as "got in another way".
- Anyone verified another way (`/verify`, automatic verification or the reconciliation) has their open applications in both communities closed the same way, naming the staff member for `/verify`.
- An approved applicant who is in the server without the verified role a few minutes later is reported to staff once.
- **The main chat** is where Member of the Week goes (`VG_MOTW_CHANNEL`, `VC_MOTW_CHANNEL`), or the weekly digest channel if that is not set. Only approvals are posted there, never denials. With neither channel, there is no welcome. The post mentions the person and pings nobody else, and goes up only once the API has accepted the decision, since it cannot be taken back: if the API is slow, when it answers.

**Join message.** Someone who joins a main server and is not verified on joining is told what to do, in the apply channel with a mention (which they can always see) and by DM if theirs are open. The bot asks the API as they join:

- Applied here: we have your application, wait until staff decide. Their application is posted at once rather than at the next sync.
- Applied only in the other community: that application counts, since approval there lets them in here too. No apply link and no removal warning.
- Not applied anywhere (including after a denial or withdrawal): how to apply, with the link, that someone referred by a member can say so in the waiting room, and the removal deadline while removals are on.
- The API does not answer: a message that is true either way.

The messages name the waiting room as a channel (the apply channel if no waiting room is set), never "here", since the DM copy is read by nobody but them.

Nothing is sent where the apply channel is not set, nor to bots and staff. While a community is not accepting applications, only people who already applied are messaged.

**The waiting room.** Every 10 minutes, for each community, the bot looks at everybody in its server who is not let in (no verified role), and asks the API whether each has an open application in either community. Bots, owners, staff of either server, people let in on the other main server, and anyone being decided on are left out.

- **Each person has a clock.** It starts at the latest of: joining, applications opening or reopening, their last application closing in either community, losing the verified role, **posting in the waiting room**, reminders being switched on, and the end of an API outage of more than 30 minutes (nobody could apply during it). A post counts in the waiting room in admin, `VG_WAITING_ROOM_CHANNEL` / `VC_WAITING_ROOM_CHANNEL`, the apply channel, and threads in them, but not Discord's own "joined" message.
- **Reminder**, while reminders are on: `reminder_hours` (8) after the clock started, a mention in the apply channel and a DM. It links the application page, asks whether they applied with a different Discord account, and says a referred person can say so in the waiting room. While removals are on, it also says when they will be removed. At most 20 a run, 10 to a message. A reminder only counts if the channel message went out; the DM is a courtesy.
- **Removal**, while removals are on: at `kick_hours` (24) after the clock started, and at least 16 hours after a reminder that warned them (whatever the hours in admin say), which was given since removals were last switched on. They get a DM (once, however many tries the removal takes), then are kicked, never banned, through `lib/applications/removal.js`. The staff log lists who was removed.
- **Just before each removal**, one person at a time, everything is asked again: Discord (still here, still not let in, not staff, not being decided on, the bot can remove them), the API (still no open application, and their time is still up), the other servers (only "unknown member" counts as not there), and the waiting room's messages and threads (archived ones too) back to their warning, for posts made while the bot was not listening. Anything that cannot be checked means no removal. All but the other servers are asked again after the DM, right before the kick. Someone the bot cannot remove is reported and tried again a day later.
- **Never more than 10 removals at once on its own.** With more due, nobody is removed: the staff log gets the list and a **Remove these N** button. Removals stay held, however few are due, until it is pressed or nobody is due. Only staff can press it, each person is checked again first, and the list goes out of date after a day, when a new one is posted. A long list of who was removed is attached as a file.
- **Left alone:** anybody with an open application, anybody the API did not answer about, and anybody approved or let in since they joined who has no role (they are listed for staff to fix with `/verify`).
- **Paused** while the settings are more than 10 minutes old and while the community is not accepting applications (reopening restarts every clock and voids warnings). Also paused, and staff are told at most every 6 hours, while a member list of this or another server cannot be read in full, if the bot's verified role is missing from the server or differs from the one in admin, and if more than half the server would count as not let in.
- **The daily report** goes to the staff log once a day, and when a switch changes, also while reminders and removals are off: who is over the time limit, who was reminded and when they are due, who has not been reminded yet, subscribers and boosters (listed apart, treated the same), and how many have applied or are unknown. The full list is attached. Review it before turning removals on.
- **Staff reminders:** an application posted at least `staff_reminder_hours` (24) ago whose applicant is in the server goes to the staff log with a link, then daily until it is decided, up to 25 at a time, longest unmentioned first. Not while staff are waiting for the applicant's answer.

The state (when each person was first seen, posted, reminded and warned) is `applications-waiting-room.json`, beside the other files. If it is lost, everybody gets a new clock, which only gives them longer.

The bot needs, in each applications forum: View Channel, Create Posts (Send Messages), Send Messages in Threads, Embed Links, Add Reactions, Read Message History and Manage Threads. Leave "Require tags when posting" off: the bot adds no tags. Staff are told if it cannot post.

The bot needs, in the apply channel and waiting room: View Channel, Send Messages and Read Message History. If AutoMod limits mentions, the bot has to be allowed 10 in a message. It needs Kick Members, and its role above the people it removes.

The saved settings, the queue, the post state and the waiting room are `applications-settings.json`, `applications-outbox.json`, `applications-posts.json` and `applications-waiting-room.json` in `~/.config/vice-verify-bot/`, beside the `.env`. The queue can hold reasons and private notes from staff, so it is kept out of the project folder, which is under `public_html`. Do not delete it while updates are waiting.

### Hourly Reconciliation

Every hour (and once at startup) the bot sweeps both main servers to catch anything the live event handlers missed during downtime or a transient API failure:

- Members verified on the other main server but missing the verified role here get it granted.

Bots, staff, and server owners are skipped. Every correction posts to the server's bot log channel.

### Vice Radar (Squad Matching)

Opt-in presence matching, so squads form without anyone having to ask "who's on?".

- Members opt in with `/vice-radar join`. `/vice-radar leave` opts back out.
- **Everyone with a visible activity status is counted**, opted in or not. The role decides only whether that person is DM'd about a match, never whether they are counted toward one. The headcount in a DM or a public post is the real number of people playing.
- When **two or more** people are playing the same game at the same time, every opted-in member among them gets one DM, provided the game has been allowed (see below). At **three or more**, a public embed also posts to the radar channel. The two thresholds are deliberately different: a pair overlapping is worth a private nudge to the two people it concerns, not a post everyone sees.
- Only activities Discord reports as *Playing* count. Streaming, Listening (Spotify), Watching, and custom statuses are ignored. Games are matched on their exact activity name.
- While a squad stays together, the public post repeats only when the headcount reaches a **new high**. Once the count falls below two, the streak resets — the next time it reaches two, it's treated as brand new.

**The DM.** One per opted-in member per streak, and only ever one: when somebody else starts the same game, the DM they already have is **edited** rather than a second one sent. Late joiners get their own DM immediately — nobody waits for a gathering window.

- When at least one other person in the match is on Radar, the DM lists them by name, with a **Message** button for each (ten at most; anyone past that is still named) and a highlighted **Start a group chat** button. Anyone in the match who isn't on Radar is counted in a closing line rather than named.
- When the recipient is the only person in the match on Radar, there is nobody to introduce, so the DM instead says how many others are playing and gives three ways to round up a squad: a lobby in the LFG channel, posting that they are looking for players, or asking around in the server. The LFG channel gets a jump-link button, because a `<#id>` mention is not reliable inside a DM.
- Edits are gathered onto a three-second timer, so five people starting at once costs one round of edits rather than five. Nothing delays a first DM.
- Opting in **while already playing** gets you the DM for the match you are in straight away, rather than waiting for your next presence event. Opting out mid-match drops you from everyone else's next round of edits, but leaves you counted in the headcount — tracking has never been tied to the role.
- A DM that can't be delivered or edited (closed DMs, bot blocked, message deleted) is logged once and left alone. It is never retried, because the retry would arrive as the duplicate this design exists to avoid.
- **Only allowed games get a DM.** The default policy is `allowlist`: Radar DMs only about games that have been allowed, and undecided games are held (no DM). The bot learns games from presence. The first time an undecided game reaches 2 players it posts a review card with **Allow DMs** / **Block DMs** buttons to the guild's bot log channel (owner only). For a bulk pass, `/radar-dm-games review` pages through everything still undecided. Public callouts and the board headcount are unchanged and still count every game, allowed or not.
- **Discord Activities get no DM.** Wordle and the rest are played inside Discord with whoever is already in the call, so a DM telling you to go and find players is noise. Controlled by `RADAR_DM_IGNORED_GAMES`, DMs only: the public callout and the board count are unaffected. It is a hard block above the registry: an Allow cannot override it.

**`/radar-dm-games`** (owner only) manages the per-game allowlist:

| Command | What it does |
|---|---|
| `/radar-dm-games review [status]` | Pages through games by status (pending by default), 25 at a time, most played first. Two select menus allow or block the picked games; each pick saves at once. |
| `/radar-dm-games allow\|block\|reset game` | Sets one game. `game` autocompletes from known games, undecided ones first, and leaves out games already in the state you are setting (so `allow` hides allowed games). Free text is still accepted, so a game can be allowed before anyone has played it. `reset` puts it back to undecided. |
| `/radar-dm-games list [status]` | Lists games with their status. |
| `/radar-dm-games policy mode` | `allowlist` (default, undecided games are held) or `blocklist` (undecided games DM, only blocked ones are held). Stored in the state file, so changing it needs no deploy. |

Registering `/radar-dm-games` needs one PM2 restart; after that, deciding games never does.

**The callout subtext** is now two lines: one for multiplayer (use `/vice-radar join` or grab the role to be pinged when others are playing), one for single-player (tell us about it in the main chat). The `/vice-radar join` reply likewise says "For multiplayer games" rather than promising a DM for whatever you play.

**The group chat button** creates a **private thread** in the radar channel and adds everyone in the match who is on Radar. A bot cannot open a real group DM: that endpoint belongs to Discord's retired GameBridge SDK and needs an OAuth2 token from every person who would be in it, so a thread is the closest thing on offer. Pressing it again points at the same thread rather than making a second one, and somebody who starts the game later is added to it on the next round of edits. A button from a match that has since ended answers that it has ended. Being counted in a match is not consent to being put in a chat about it, so only opted-in members are added.

> Because the thread is private, staff cannot see it unless they hold Manage Threads. If that matters more than the privacy, change `ChannelType.PrivateThread` in `lib/radar/index.js` to `PublicThread` and drop `invitable`.
- Runs per server: Vice Gamers, Vice Creators, or both, depending on which `*_RADAR_ROLE` / `*_RADAR_CHANNEL` pairs are set. `/vice-radar` is only registered in servers where Radar is configured.

**Where the public callout goes** is `*_RADAR_CALLOUT_CHANNEL` when set, and the radar
channel otherwise. They are separate settings because `VG_RADAR_CHANNEL` feeds three
different things: the callout, the private group-chat threads a Radar DM can open, and the
"your DMs are closed" notice for event RSVPs. Moving the loud one into a busy channel
should not drag the other two along with it.

**No Radar post can mass-mention.** Mentions inside an embed never notify anybody, which
is what the callout and the digest both are, and both set `allowedMentions: { parse: [] }`
on top of that. The one deliberate ping in the radar channel is the closed-DM notice,
which now names the one user explicitly so an event title cannot smuggle in anything else.

**The icon** is looked up by name (`:viceradar:`), never by ID, and resolves to a plain CDN image URL — so it can live in any server the bot shares, or be uploaded in the Developer Portal as an application emoji, which belongs to the bot rather than to any server. Server emojis are checked first, application emojis second. If neither has it, the embeds fall back to a `Vice Radar 🌴` author line with no thumbnail and the log says so once.

State is held in memory only and rebuilds itself within seconds of a restart as presence events arrive, so nothing is persisted to disk. That includes the DMs sent for a match: after a restart, a group-chat button from before it answers that the match has ended.

`RADAR_PRESENCE_DEBUG=true` logs every activity on each presence event (name, type, application ID and flags) for one purpose: finding out how Discord Activities actually arrive, since the exclusion above matches on the name and would be better keyed on the Embedded activity flag if that flag proves reliable. It logs member IDs, never anything anybody has said. Off by default and not meant to stay on.

**Two things gate this feature outside the code:**

1. The **Presence Intent** must be enabled on the Bot page of the Discord Developer Portal. Without it presence events never fire — silently, with no error.
2. Each member must have **Settings → Activity Privacy → "Display current activity as a status message"** turned on. With it off, Discord shows nobody what they're playing, the bot included. There is no way to detect or work around this from the bot side.

### Weekly Top 5 Games (Vice Gamers only)

A Sunday 5:00 PM Eastern post in the callout channel: **"What the Lounge played this
week"**, the five games the most people actually played.

- **Who is counted:** every non-bot member whose Discord activity is visible. The Radar
  opt-in role has never decided who is *counted* - only who gets DM'd - and counting
  everyone is what makes the title of the post true. The member-facing way out is the one
  the footer names: **Settings → Activity Privacy → "Display current activity as a status
  message"**. Turn it off and nothing about you is read, by this or by Radar.
- **Sampling:** every five minutes, aligned to wall-clock slots, each sample credits five
  minutes to every (member, game) pair it can see. A slot already sampled is skipped, so a
  restart inside five minutes cannot double count. Missed slots are not backfilled - the
  bot was not watching, so it does not know what was on.
- **Eligibility:** 15 minutes on a game inside the window (three samples) before a member
  counts toward it. A game fewer than **2** people played is left out entirely, which also
  means the post can never single one person out.
- **Ranking:** unique players first, total hours as the tiebreak. Up to five lines, fewer
  if fewer qualify. From week two each line carries `up N`, `down N` or `new`.
- **The window** is the seven calendar days ending at post time, in `America/New_York`.
  Across the November clock change that is 169 hours, not 168, and the first post of
  Nov 1 2026 fires at 22:00 UTC rather than 21:00. Nothing here caches a UTC offset:
  it reuses `lib/lobby/time.js`, which scans forward in UTC and asks `Intl` what the local
  clock says. There are tests pinning both instants.
- **Idempotent:** the Eastern date of the last handled Sunday is on disk, so neither a
  second pass nor a restart can post twice. A post missed at 5 PM still goes out later the
  same Eastern day; after midnight the week is skipped and staff are told rather than a
  day-late post appearing.
- **Privacy of what is stored:** the post names nobody and cannot mention anybody. The
  per-member minute counts it is computed from are deleted as soon as the digest that
  consumed them has posted, and a member who leaves the server is forgotten immediately.
  What survives the week is the ranking: game names and counts, no member IDs.

**Curating the game list.** Discord reports the same game under different names, and some
things that are not games report as *Playing* at all. Two owner-only commands handle it
without a deploy, reading `data/radar-games.json` fresh on every pass:

| Command | What it does |
|---|---|
| `/radar-digest-preview` | Renders the last seven days privately, posting nothing and recording no week. Also lists how many games the 2-player rule held back and which titles are not yet grouped, which is how the lists get curated. |
| `/radar-games alias add\|remove\|list` | Merges reported names into one entry with one display name, for example every GTA variant into **Grand Theft Auto** and every emulator into **Retro / Emulation**. |
| `/radar-games exclude add\|remove\|list` | Ignores an app that reports as Playing but is not a game: code editors and launchers. |

A game is keyed by its rich-presence application ID when it has one and by its normalized
name otherwise, so the same title can arrive under two keys when only some members have
rich presence for it. That is exactly what the alias list is for: list both and they merge.

> The seeded alias and exclude lists are **guesses at the strings Discord reports, not
> observed ones**. Run with `RADAR_PRESENCE_DEBUG=true` for ten minutes, look at what comes
> back, then fix them with `/radar-games`. Registering the two new commands needs one PM2
> restart; after that, curating never does.

**History.** Each week's result is queued for `api.vicers.net` so the site can use it
later, as aggregates only. The write never blocks the post and retries on the next pass.
It is gated behind `RADAR_DIGEST_API_ENABLED` because the endpoint does not exist yet; the
contract is one POST per week to `/api/gaming/weekly-game-stats/` with the `X-Bot-Secret`
header, a `games` array of `{ game_key, display_name, unique_players, total_hours, rank }`,
upserting on `(community, week_start, game_key)`.

### Activity Roles (Active / Inactive / Ghost)

A daily sweep labels every eligible member on the two main servers with one of two
hoisted roles, so active members group above inactive ones on the member list. A third
label, Ghost, is optional (see "Ghost label" below).

**What counts as activity:** messages in guild channels (threads and forum posts
included), and voice or stage sessions of at least `ACTIVITY_VOICE_MIN_MINUTES`. A voice
session in the channel of a currently running scheduled event is recorded as event
attendance. Presence, reactions, slash commands, Vice Radar, and marking "Interested" on
an event all deliberately **do not** count.

**Who is exempt** (checked in this order, carrying neither role): bots, the server owner
and `VICER_ADMIN`, staff, subscribers, boosters, holders of a configured **exception role**,
anyone added with `/purge-exempt`, anyone with an open application (known only in a server
whose applications forum is set, from the last read of the applications), and members who
joined within `ACTIVITY_NEW_MEMBER_GRACE_DAYS`.

**Exception roles** are the ten `VG_*` / `VC_*` role IDs above — Event Coordinator, Recruiter,
Star Artist and so on. Each is matched only in its own server, never across servers. Because
ten IDs are entered by hand, every configured ID is checked at boot: anything that is not a
valid snowflake, or does not resolve to a role in that server, is named by its exact env var in
a staff-log warning — including when the ID turns out to be a role in the *other* server, which
is the likeliest mistake. `/activity user` names which role granted the exemption.

**Active in either server counts as active in both.** A member active in one main server within
the window is exempt in the other rather than labeled Inactive there, so they are never listed
by `/purge` in the server they happen to be quiet in. Someone active in *both* keeps the Active
role in both — the check runs after their own activity, not before it, so it never strips a
label they earned. Someone quiet in both is Inactive in both and purgeable in both. The check
reads the other server's raw activity record, never its classification, so the two servers
cannot end up asking each other in a loop.

`/purge` **refuses to run** when the other main server cannot be reached, its member list cannot
be fetched, or its seeding is not complete — being wrong there would mean removing someone who
is active. The daily sweep instead warns and carries on, since the worst a sweep can do is leave
an Inactive label in place.

Boosting is read live off the member on every classification (`premiumSince`, falling back
to the guild's managed booster role), so a member who stops boosting is classified on
activity again from their next evaluation — there is nothing to persist or clean up.
Subscriber exemption depends on the `VG_TIER_*` / `VC_TIER_*` role IDs being set:
`/purge` refuses to run in a server where none of them are configured, because
subscribers could not be recognized and would appear purgeable.

**Seeding:** on first run the bot backfills message history back to the label window, so
labels are meaningful on day one. It is resumable, checkpointing after every channel.
Discord exposes no voice history, so voice activity cannot be backfilled — a member whose
only recent activity was voice will look inactive until live tracking catches them.

**Tracking-only mode** is the default (`ACTIVITY_ROLES_ENABLED=false`): signals are
recorded and the daily sweep posts what it *would* do, without touching a single role.
Set the flag to `true` and restart to let it label for real.

**Instant labeling:** a member who posts or completes a qualifying voice session is
labeled within seconds rather than waiting for the next daily sweep. This covers both a
member carrying Inactive (moved back to Active) and a member carrying no label yet
(labeled for the first time). Exempt members are left alone, and anyone already carrying
Active short-circuits on a single cache lookup, so ordinary chatter costs no API calls.

#### Ghost label

A Ghost is someone who joined and barely showed up. A member is a Ghost when they are not
exempt for any reason above, joined at least `GHOST_THRESHOLD_DAYS` ago, have sent
`GHOST_MAX_MESSAGES` or fewer messages since joining, and have never had a qualifying voice
or event session. Messages and voice count across both main servers together, under the same
rules as activity, so one message in each server is two messages.

- **Ghost comes before Active.** One message last week does not make someone who joined months
  ago Active. A Ghost's first message leaves them a Ghost, and a second makes them Active.
- **Settling in.** While the label is live, a member who joined under `GHOST_THRESHOLD_DAYS`
  ago and has not shown enough yet carries no label instead of Inactive.
- **It does not come back.** Once a member has sent enough messages or had a voice session,
  they are marked as engaged in each main server they belong to. If they go quiet later they
  read as Inactive, not Ghost. Leaving a server removes that server's record, so someone who
  left and rejoined starts again, unless they stayed engaged in the other server.

**Both servers or neither.** The label needs both Ghost role IDs. With them set and
`GHOST_ROLES_ENABLED=false` the bot rehearses: it counts messages, scans history, and posts a
"Would Be Ghost" list when the scan finishes and with every daily sweep. No role or
classification changes. `ACTIVITY_ROLES_ENABLED` must also be `true` for the role to apply.

**History scan.** The seeding below covers 30 days and cannot count messages, so a separate
scan reads both servers back to when current members joined. It checkpoints after each channel.
Nobody is a Ghost, and labels work as if the feature were off, until the scan is complete in
both servers.

- A channel that fails to read, or that reaches the 100,000 message limit for one pass, leaves
  the scan `incomplete`. It carries on before the next daily sweep, or on a restart.
- Channels the bot has no access to do not block it. The completion report lists them. Someone
  who only posted there looks like a Ghost, so review the list before switching the label on.
- After a restart, or a dropped connection that could not be resumed, the bot reads everything
  since its last saved heartbeat before the scan counts as complete again. Messages found this
  way also update "last active", so someone who posted while the bot was offline is not read as
  Inactive. This needs both Ghost role IDs set, but not `GHOST_ROLES_ENABLED`.
- Known gaps: Discord has no voice history, deleted messages cannot be seen, and archived
  private threads may be missed. Voice before the Ghost roles were configured is known only if
  it was the last thing the member did.

Raising `GHOST_MAX_MESSAGES` later does not bring back members already marked as engaged.

### Purge (`/purge`)

Owner-only, discretionary, and **never automatic**. `/purge` removes members who
currently hold the role named by its required `target` option: `ghosts`, `inactive` or
`both`. There is no separate purge window and no `days` option. The labels are the only
time-based rules; when to act on them is the owner's call.

A member is removable only when the label they carry matches their computed status and that
status is in the target. `ghosts` and `both` are refused unless `GHOST_ROLES_ENABLED` is true
and the history scan is complete in both servers, at the preview and again on confirm.

Nothing is removed without an explicit confirmation:

1. `/purge` always produces a **dry run** first, listing candidates longest-inactive
   first, with each skip category counted.
2. Exempt members, anyone who now reads as active despite a stale role, anyone whose label
   does not match their status, and anyone the bot cannot remove are all held back and listed
   separately.
3. A danger-styled **Confirm** button (plus Cancel) is attached, usable only by the owner
   who generated that preview, expiring after 5 minutes.
4. On confirm, candidates are **recomputed** and only the intersection with the preview is
   acted on, so anyone who became active, got exempted, or left in between is dropped. Each
   member is checked once more right before their own removal.
5. Each member is DM'd (by default), then removed, with a log line written as they are
   processed. The `send_dm` option on `/purge` is **required**, so whether to DM is an
   explicit decision on every run rather than a default that can be forgotten — and it needs
   no restart or config change. The preview always states which way it is set.
   The DM links the application page of the server they were removed from: that
   community's `apply_url` in admin, otherwise https://vicegamers.com/apply/ or
   https://vicecreators.com/apply/. A `PURGE_REAPPLY_URL` that is set overrides both servers
   with whatever it says, so leave it blank.

**By design there is no automatic removal anywhere in this feature:** no timer, flag,
env var, or startup path can trigger a purge or skip the confirmation, and a bot restart
mid-purge does not resume it. Holding the Inactive or Ghost role is a label and nothing more.

`/purge` is one of only two code paths that remove
a member from a main server. The other is `lib/applications/removal.js`, used by Deny and,
while its removals are switched on, the waiting room (see "Applications").

Related commands, both owner-only:

- `/activity summary [list]`: counts of active, inactive, Ghost and exempt (by reason),
  seeding status, and how many members hold each role `/purge` can target.
- `/activity user <member>`: one member's status, last activity, last signal, message count
  (0, 1 or 2+) and whether they have had a voice session.
- `/purge-exempt add|remove|list` — an exempted member carries neither role and is never
  purged, exactly like staff.
- `/purge-exempt clear [note_contains]` — the bulk undo. Removes manual exemptions and returns
  those members to normal labeling, with a preview and a Confirm press, exactly like `/purge`.
  Use `note_contains` to clear a temporary batch (say everything noted "oct purge hold") while
  keeping long-term exemptions. This changes **labels only**: members who come back as Inactive or Ghost
  stay in the server until a later `/purge` you confirm. The run posts a report plus a recovery
  JSON of the removed entries, so any of them can be re-added with `/purge-exempt add`.

### Gamer ID Forum Cleanup

Gamer IDs live in a locked forum channel on Vice Gamers, one thread per platform, where members
post their IDs as replies. When someone is no longer in the server their replies are removed, so
the threads stay useful.

This deletes **messages only** — never a member, never a role. Three triggers reach the same code:

1. **A member leaving.** Their ID is queued and the scan runs after 60 seconds of quiet, so a
   burst of departures (a `/purge` run, for instance) produces one scan rather than one per
   person. Each queued member is re-checked against Discord first, so anyone who rejoined during
   that window is left alone.
2. **A daily reconcile**, 35 minutes after boot and every 24 hours after. This is the safety net
   for leaves the bot was offline for or restarted through, since the listener only fires while
   connected.
3. **`/gamer-id-sweep`** (owner only), the one-time retroactive pass for everyone who had already
   left before the feature existed. Never needed again after rollout.

`/gamer-id-cleanup enable|disable|status` (owner only) controls whether triggers 1 and 2 actually
delete. Trigger 3 always previews and always deletes on Confirm, whatever that is set to.

Safeguards:

- **Automatic cleanup is off until you switch it on**, with `/gamer-id-cleanup enable`. While
  it is off, the leave listener and the daily reconcile scan and report what they *would*
  delete, and delete nothing. The setting is persisted, so it survives restarts, and
  `/gamer-id-cleanup status` shows the current state and who last changed it. It defaults to
  off whenever there is no state to read — a fresh server, a deleted or unreadable file —
  since report-only is always the safe direction.
- **`/gamer-id-sweep` always previews first**, with a per-thread breakdown and an attached list,
  and deletes nothing without a Confirm press from the owner who generated it. On confirm the
  scan is re-run rather than trusting the preview, so anyone who rejoined in between keeps their
  posts. Cancel and the 5-minute expiry both delete nothing. It **does** delete on Confirm even
  while automatic cleanup is off — that is the point of the one-time retroactive pass: you review
  it and run it before ever switching the automatic paths on.
- **A short member list aborts the run.** If the member fetch fails, or comes back below 90% of
  the server's own count, the run stops without deleting — a truncated list would make current
  members look departed, which is the one genuinely dangerous failure here.
- **Bots, webhooks and system messages are never touched.** Pinned replies from departed members
  are removed like any other.
- **Message content is never logged.** The staff-log embeds and `gamer-id-log.jsonl` record author,
  thread and message IDs only, because the content is the thing being removed.

### Introductions Forum Cleanup

Vice Gamers and Vice Creators each opt in by setting their introductions forum. When the member
who made an introduction post is no longer in the server, **the whole thread is deleted**, so the
forum lists people who are actually here. It is a sibling of the gamer ID cleanup with the same
safety posture, and its own toggle: turning gamer ID cleanup on never starts deleting threads.

The same three triggers: a member leaving (60 seconds of quiet, re-checked against Discord so
anyone who rejoined keeps their thread), a **daily reconcile 50 minutes after boot** and every 24
hours, and the one-time **`/intros-sweep`** (owner only). `/intros-cleanup enable|disable|status`
(owner only) controls whether the first two delete. It is **off until switched on**; while off they
report what they would delete, and with a backlog the daily reconcile posts that report every day
until the sweep is run.

What is and is not removed:

- **Only threads the departed member started.** Their replies in somebody else's thread are left
  alone. Deleting a thread **does** delete every reply in it, including current members'; the
  preview says roughly how many of the threads have replies (from Discord's message count, which is
  not exact on very old threads).
- **Pinned threads are never deleted**, whoever owns them.
- **A thread with no owner ID from Discord is skipped**, never treated as departed.
- Only thread metadata is read, never messages, so a scan is cheap.

Safeguards carried over from the gamer ID cleanup: `/intros-sweep` always previews (counts, the
oldest and newest post date, up to five sample titles) and deletes nothing without a Confirm press
from the owner who ran it; Confirm re-scans rather than trusting the preview; Cancel and the
5-minute expiry delete nothing; a member list that fails or comes back under 90% of the server's
count aborts the run; five failures in a row stop it. An archived thread is deleted directly
first, and only unarchived (once) if Discord refuses; the report says which path each deletion
took. Thread titles are user-written, so **logs, embeds and the attached preview list carry IDs
and timestamps only**; the titles appear only in the owner's ephemeral preview.
`introductions-log.jsonl` records one line per deleted thread.

### Member of the Week

Our replacement for the Mee6 module. Vice Gamers and Vice Creators each opt in by setting both
a role and an announcement channel. Every **Monday at 9:00 AM Eastern** (`LOBBY_TZ`), for the week
that just ended, the bot announces the most active member with their avatar and how many messages
ahead of the runner-up they were, gives them the Member of the Week role, and takes it from whoever
held it before.

- **Messages only**, counted per server in `motw-state.json` (IDs and counts, no content; three
  weeks kept). Bots, webhooks, system messages, `ACTIVITY_IGNORED_CHANNELS`, `MOTW_IGNORED_CHANNELS`
  and threads under those are not counted. Deleted or edited messages are not subtracted.
- **Who can win:** anyone except bots, the server owner, `VICER_ADMIN`, and that server's staff (the
  same staff users and roles as everywhere else). Excluded members' messages are still counted, and
  eligibility is decided at post time. The runner-up must also be eligible and still in the server.
  Activity exception roles (Event Coordinator, the star roles and so on) **are** eligible.
- **Ties:** more messages wins; on equal counts, whoever got there first; then the lower user ID.
- **The post** pings the winner and nobody else, and never mentions the role, so a role failure
  cannot make it untrue. An empty week, or one where nobody eligible posted, posts nothing and
  leaves the role where it is.
- **The role:** given to the winner first, then removed from the previous holder and from anyone
  else the bot sees holding it (a manual assignment, or the last Mee6 winner). So a role given by
  hand is taken back the next Monday. The bot's role must sit above the Member of the Week role.
- **Tracking-only until `MOTW_ENABLED=true`.** Each Monday then writes a staff-log rehearsal of who
  would have won and who would gain and lose the role, and posts nothing.
- **Never twice.** A week is marked handled only once its post has gone out. A missing channel or a
  failed post is retried every minute (logged once an hour); a member lookup that fails for any
  reason other than "left the server" also retries rather than skipping them. A Monday missed
  entirely while the bot was down is logged and skipped, not announced late. The first window after
  setup starts mid-week, so its announcement says so in the footer.

`/motw status` and `/motw standings` (owner only, read-only): whether everything resolves and the
bot can manage the role and post in the channel; and this week so far, who is excluded and why,
who would win now, and the announcement exactly as it would be posted. There is deliberately no
command that posts or resets.

**Rollout:** turn off the Mee6 module first, or two bots will fight over the role. Set the role and
channel, restart, check `/motw status`, let one Monday run tracking-only and compare the rehearsal
with `/motw standings` taken just before 9:00, then set `MOTW_ENABLED=true` and restart. Setting it
up just after a Monday boundary avoids a partial first week.

### Question of the Day and Would You Rather

Two posts a day in each server's main chat (`VG_QOTD_CHANNEL` / `VC_QOTD_CHANNEL`, or the Member
of the Week channel when those are blank): a **Question of the Day at 10:00 AM** and a **Would You
Rather at 6:00 PM**, on the Eastern clock all year (`LOBBY_TZ`), so the times do not move with
daylight saving. Each server has its own question sets, uploaded with `/qotd`.

- **The posts.** The Question of the Day is an embed with the question and the footer "Answer right
  here in chat", with the set's name in front for a seasonal set. There is no thread, so replies
  stay in the main chat (and count toward Member of the Week and activity like any message). The
  Would You Rather is an embed with both options, and the bot adds 🅰️ then 🅱️ to vote with. The
  bot's own reactions add one to each count, and Discord cannot stop a member voting for both.
- **Nobody is pinged.** Every post sends with no allowed mentions, and uploads reject `@everyone`,
  `@here`, mention syntax and curly-brace placeholders like `{name}` outright.
- **Sets** live in `data/qotd-sets.json` (gitignored, so back them up with `/qotd export`). It is
  read fresh on every draw, so uploads and hand edits apply without a restart. A set is either a
  base set or seasonal, with a yearly `MM-DD` to `MM-DD` window (inclusive, Eastern date; a start
  after the end wraps the new year; `02-29` is refused).
- **What gets posted.** While a seasonal set's window is open it supplies every post until it is
  used up, then base sets fill in. Nothing repeats until its set has gone through every item: base
  sets then start over, and a seasonal set starts over the next season. Sets are picked weighted by
  what they have left, and the same tag is avoided twice in a row when another is available (so the
  Creators questions move between music, art, development and so on).
- **Tracking-only until `QOTD_ENABLED=true`.** Each slot then writes one staff-log rehearsal a day
  with a sample, and nothing is posted or used up.
- **Never twice.** A slot is marked handled for the day as soon as its post is sent, before the
  reactions, and written to disk straight away. A missing channel, a missing permission (View
  Channel, Send Messages, Embed Links) or a failed send is retried every minute, logged once an
  hour. After downtime a missed Question of the Day is still posted until 6:00 PM and a Would You
  Rather until midnight; after that the slot is skipped and logged. With no sets, it logs once and
  posts nothing. State is in `qotd-state.json` (ids only).

`/qotd` (owner only, every reply ephemeral, acts on the server it is run in):

| Subcommand | What it does |
|---|---|
| `upload file name type [mode] [window_start] [window_end]` | Adds a `.csv` or `.json` file (1 MB, 5,000 items a set) to a set, creating it if needed. CSV needs a header: `text,tag` for Question of the Day, `a,b,tag` (or `option_a,option_b`) for Would You Rather; `tag` is optional. JSON is an array of the same objects, or a `/qotd export` file. Replies with what was added, duplicates, every rejected line and why, and the first three items. `mode: replace` swaps out every item after a Confirm button; questions already in the set keep their place in the rotation. |
| `sets` | Every set: type, enabled, window and whether it is open today, item count, items left. |
| `toggle name` | Enable or disable a set. |
| `window name [window_start] [window_end]` | Set a window, or leave both blank to make it a base set. |
| `delete name` | Delete a set, after a Confirm button. |
| `preview type` | Which seasonal sets are open today and a sample post. Uses nothing up. |
| `post-now type` | Posts the next one now and marks today's slot handled, so the schedule does not post it again. Works with `QOTD_ENABLED` off, for testing in a test channel. |
| `export [name]` | One JSON file per set, which `/qotd upload` takes back, with the options to restore each. |

Dedupe ignores case, spacing and punctuation, and a Would You Rather with its options swapped counts
as the same one. Text with a link is accepted with a warning.

**Rollout:** deploy with `QOTD_ENABLED` unset (optionally with `VG_QOTD_CHANNEL` and
`VC_QOTD_CHANNEL` pointing at private test channels), check the startup line in the staff log and
that `/qotd` appears, upload the starter sets, check `/qotd sets` and `/qotd preview`, then
`/qotd post-now` each type in the test channel. Point the channels at the main chat (or blank them
to use the Member of the Week channel), set `QOTD_ENABLED=true` and restart. Turn the old QOTD and
Would You Rather bots off first, or the chat gets both.

### LFG Lobbies

Helps members with awkward schedules line up games together. Everything is bot-side: the
feature stores its own state in `lobby-state.json` and makes no calls to the Vicers API or
anything else outside Discord.

**`/lfg-profile`** is each member's profile — weekday and weekend time blocks, platforms,
games, gamertags, and whether they want nudges. The panel saves as you pick, so there is no
Save button. `/lfg-profile timezone` is the one thing that has to be set first: every time
in the feature is stored as an instant and rendered in each viewer's own local clock, and
without a zone the bot cannot offer sensible start times.

**`/lobby create`** opens a seat-limited lobby for a time you pick from a list, and
`/lobby now` opens one starting immediately. Both **require** you to say where you are
playing: either **In-game** (meet up in the game itself) or one of the server's voice
channels, picked from a list. There is no silent default, so a card never claims a voice
channel the host did not choose. Each lobby gets a card in the LFG channel with
Join, Maybe, Leave and Show tags, plus host controls for seats, note, crossplay, saving a
template and cancelling. Every card gets its own thread, which is where reminders and
chatter go.

- **Weekends and holidays.** The weekend blocks on a profile also apply on US federal
  holidays, and a holiday that lands on a Saturday or Sunday frees the Friday before or the
  Monday after. This drives the default `when` list, nudges and `/lobby-stats`. With `when`
  left blank, a work day offers the evening hours and a free day offers the whole day (the
  hours are constants at the top of `lib/lobby/time.js`), always including today, tomorrow
  and the next two free days. A typed search such as `sat` is spread across the matching
  days on the hour, and typing more (`sat 8`) narrows it to half hours. Any time can still
  be reached by typing, so a missing holiday never blocks anyone. Add or remove days
  without a deploy in the gitignored `data/lfg-free-days.json`, which is read fresh when it
  changes (a missing file means the built-in holidays, a broken one is logged and ignored):

  ```json
  {
    "add": [
      { "month": 12, "day": 24, "name": "Christmas Eve" },
      { "month": 11, "weekday": "thu", "nth": 4, "offsetDays": 1, "name": "Day after Thanksgiving" },
      { "date": "2027-07-05", "name": "One-off day" }
    ],
    "remove": ["Columbus or Indigenous Peoples' Day"]
  }
  ```

  An entry is a fixed `month` and `day`, an `nth` weekday of a `month` (`nth` 1 to 5, or
  `"last"`, with `weekday` as `mon` to `sun`), or an exact `date`, each with an optional
  `offsetDays`.
- **Seats and the waitlist.** Once the seats are gone, joining puts you on the waitlist. If
  somebody leaves, the first person waiting is moved in, mentioned in the thread and DM'd.
  Raising the seat count absorbs the waitlist in order.
- **Maybe** holds no seat and can be upgraded to Join later.
- **If a lobby is cancelled**, everyone who had signed up — confirmed players, maybes and
  the waitlist — gets a thread mention and a DM saying which lobby, when it was due and
  why. This covers all three ways a lobby can end up cancelled: the host or staff pressing
  Cancel, the host leaving the server, or the card being deleted. A cancelled or expired
  card is removed after `LOBBY_DEAD_CARD_CLEANUP_MINUTES` rather than the full day a
  completed lobby gets, since it is only clutter.
- **The host is told when somebody else ended their lobby** — staff pressing Cancel, or the
  card being deleted — in a DM of its own, naming the real cause rather than the "host or
  staff" wording members see. A host who presses Cancel themselves gets nothing, and
  neither does a host whose lobby ended because they left the server. The staff member's
  confirmation says how many people were told, and that the host was among them.
- **Crossplay off** means a lobby only accepts members whose profile lists its platform.
  Turning it off later applies to new joins only; anyone already seated keeps their seat.
- **Gamertags** are opt-in and are shown only to people confirmed in the same lobby, through
  the Show tags button. They never appear on the public card.

**Reminders** go in the lobby thread, never as DMs: a thread mention cannot produce a
closed-DM callout. There are two: one `LOBBY_REMINDER_MINUTES` before the start (an hour by
default), then a "starting now" at the start. A lobby booked inside that window — including
anything from `/lobby now` — skips the reminder and gets only the start post, since a
reminder arriving moments after the card is just noise. If a lobby has a minimum player
count and it is unmet at the reminder, the host gets Run anyway and Cancel buttons — nothing
is ever cancelled automatically. DMs are used only for waitlist promotion, nudges and the
newcomer prompt.

**The board** is one message in the LFG channel showing what is live right now, what is on
tonight and what is on this week, plus a counts-only "Playing now" read from Vice Radar.
Live lobbies are listed first, and separately from the rest, because they are the only ones
somebody can act on immediately — and they are joinable until they end. It is **pinned**, edited in place as
lobbies change, and re-posted once a day at `LOBBY_BOARD_POST_HOUR` so it does not get
buried, with the weekly digest folded into the Sunday re-post. Each re-post is pinned and
the previous board deleted, so exactly one board is ever pinned. Discord's "pinned a
message" notice is cleaned up automatically.

**The LFG channel is slash-commands only.** Conversation belongs in the per-lobby threads,
which stay open to everyone. Enforcement is Discord permissions — deny Send Messages on
`@everyone`, keep Use Application Commands and Send Messages in Threads allowed — and
`LOBBY_CHANNEL_GUARD_ENABLED=true` turns on a code backstop that deletes anything which gets
through anyway and DMs the poster what to use instead, at most once per person per
`LOBBY_CHANNEL_REMINDER_COOLDOWN_MINUTES`. Bots, webhooks, system messages and `VICER_ADMIN`
are exempt. A DM rather than an ephemeral reply, because Discord's ephemeral flag only
exists on interaction responses and a deleted plain message has no interaction to answer.

**Nudges** are off by default. With them on, a member gets one DM when a lobby is opened for
a game on their profile at a time inside their availability — capped per day, held outside
their local 08:00-22:00, and switched off automatically if their DMs are closed.

**Once attendance is recorded** the lobby is closed: the card keeps its two button rows but
every control is greyed out, and the tracked thread prompts are greyed too. Anything that
cannot be greyed — an old nudge DM, a prompt posted before this behaviour existed — is still
refused server-side with a message saying attendance has been recorded. Attendance counts as
recorded whether the host confirmed it or the 24-hour voice fallback settled it.

**After a lobby ends** the host is asked who showed up, pre-filled from who the bot saw in
the voice channel. An **in-game** lobby has no voice channel to watch, so there is nothing
to pre-fill and attendance rests on the host confirming it (or the 24-hour fallback
recording it as unconfirmed). Anyone who was there can press Play again, and two or more presses create
a crew — a small named group you can invite in one go next time with `/lobby create crew:`.

**Games come only from what members submit.** There is no curated list and nothing to
maintain. A title typed into `/lobby create` or added from the availability panel joins the
server's registry; spelling variants collapse onto one key, a near-miss asks "did you mean",
and a title stays private to its submitter until a second member adds it or a lobby uses it.
`/lobby-games` (owner only) exists for typos and abuse, not routine upkeep.

Owner-only: `/lobby-stats [days]` for fill rate, show rate, repeat participation, nudge
conversion and the best overlapping availability per game — counts only, no names.

**This feature never moderates anyone.** It creates, edits and deletes messages and threads
and keeps its own state file. With the channel guard on it deletes non-command posts in the
LFG channel, which is message handling rather than action against the member. It contains no
kick, ban, timeout or role change and does not touch `lib/activity`.

One caveat worth knowing: a message deleted by the guard has already been counted by the
activity tracker, which runs on every message. If that matters, add the LFG channel id to
`ACTIVITY_IGNORED_CHANNELS` — that is a change to the activity and purge system, so it is a
deliberate decision rather than something this feature does on its own.

### Staff Activity Log

Each server has its own bot log channel (`VG_LOG_CHANNEL`, `VC_LOG_CHANNEL`). Member lifecycle events are posted there as color-coded embeds so staff can scan a channel at a glance:

| Color | Events |
|---|---|
| Blurple | Member joined |
| Green | Auto-verified, manually verified |
| Red | Operational problems staff need to act on |

Reconciliation entries reuse the join color and are marked with a 🔄 in the title.

Red entries cover anything that silently failed: a verification the bot could not carry out, a misconfigured events channel, a reconciliation pass that was skipped or crashed, and any unhandled error. Problems that aren't specific to one server — a client error, an unhandled rejection, a reconciliation sweep that crashed — are posted to both channels. Most red entries name the cause (usually a missing permission or the bot's role sitting too low) so the fix is visible without opening the PM2 log.

Notes on coverage:

- Members leaving a server are **not** logged, in either server.
- A reconciliation pass that finds nothing to correct posts nothing.

Deliberately console-only, to keep the channels scannable:

- Failed welcome DMs (a member with DMs closed) — common, and not actionable.
- A guild the bot cannot resolve at all — the log channel lookup would fail the same way.
- A member joining a server with no config entry — there is no log channel to post to.
- Per-check tracing inside the verification lookup — fires on every join on either server.
- A failed cleanup of an expired event post, and a reconciliation pass skipped because one is already running.
- `!verify` and `!announce` failures — these already reply in the channel where the command was run.

Logging never interrupts the action that triggered it: if a log channel is missing or misconfigured, the bot writes a console warning and carries on.

---

## Deployment

The bot runs on an AlmaLinux server managed with PM2. Deployments are handled via a GitHub pipeline — pushing to the main branch triggers a pull on the server and restarts `vice-verify-bot` automatically.

**Deploy notes (Vice Radar DM allowlist).** Set `RADAR_DM_ALLOWED_GAMES` before deploying: on first deploy every game that is not in the seed stops getting Radar DMs until it is allowed. If `radar-dm-games-state.json` is unreadable, it is moved aside to `radar-dm-games-state.json.corrupt-<timestamp>` and staff get one log notice; DMs are then held for everything except the seed until games are re-allowed.

---

## Bot Permissions Required

When inviting the bot to a server, the following permissions are required:

- Manage Roles
- View Channels
- Send Messages
- Embed Links (required in every log channel — all staff logs are embeds)
- Read Message History
- Manage Events (required for planned event sync feature)
- Kick Members (for `/purge`, Deny and the waiting room)
- Attach Files (required in every log channel — long activity, purge and gamer ID lists are posted as `.txt` attachments)
- Manage Messages in the gamer ID forum (to delete departed members' posts), plus Manage Threads if a thread has to be unarchived to delete in it
- View Channel, Read Message History and Manage Threads in each introductions forum (to delete departed members' threads)
- In each Member of the Week channel: Send Messages and Embed Links. The bot's role must sit above the Member of the Week role
- In each Question of the Day channel: View Channel, Send Messages and Embed Links, plus Add Reactions and Read Message History for the Would You Rather votes
- In the LFG channel: Send Messages, Embed Links, Create Public Threads, Send Messages in Threads, Read Message History, and Manage Messages — which covers editing the board, deleting finished cards, pinning the board, and removing stray posts when the channel guard is on (plus Pin Messages, if Discord lists it as a separate permission)
- In the Vice Radar channel: Create Private Threads and Send Messages in Threads (for the group chat the Radar DM offers)
- In the Vice Radar **callout** channel, when it is a different one: Send Messages and Embed Links (the public callout and the weekly top 5 digest)
- Connect / View Channels on voice and stage channels (so voice sessions are visible to activity tracking)

The bot currently has Administrator on the servers, which covers all of the above.
Administrator does **not** override role hierarchy, so the bot's own role must still sit
**above** the verified, Vice Radar, and Active/Inactive roles for it to manage them,
and above a member's top role to remove them.

### Privileged Gateway Intents

Enabled on the Bot page of the Discord Developer Portal:

- **Server Members Intent** — member joins, reconciliation, activity sweeps, LFG cleanup
- **Message Content Intent** — prefix commands and activity message tracking
- **Presence Intent** — Vice Radar and the weekly top 5 games digest; leave it off and both stop seeing anything, while the rest of the bot is unaffected

`GuildVoiceStates` (activity voice tracking), `GuildScheduledEvents` and `GuildMessageReactions`
(votes on application posts) are **not**
privileged and need no Developer Portal toggle — the code requesting them is enough.

### Server setup for activity roles (manual, not code)

1. Create the Active and Inactive roles with **Display role members separately** on for
   both, and place Active above Inactive.
2. Discord groups each member under their highest hoisted role, so where Active and
   Inactive sit relative to staff, tier, verified and Radar roles decides which heading
   people appear under. Place them deliberately.
3. The bot's top role must sit above both.
4. Add the activity env vars to the server `.env` by hand — it is not in version control.

For the Ghost label:

1. Create a Ghost role in both servers, below the bot's top role.
2. Add `VG_GHOST_ROLE` and `VC_GHOST_ROLE`, leave `GHOST_ROLES_ENABLED=false`, and restart.
3. Read the scan report, including its skipped channels, and the "Would Be Ghost" list.
4. Set `GHOST_ROLES_ENABLED=true` and restart. The first sweep, 20 minutes later, applies the
   role. `/purge target:ghosts` finds nobody before that.

---

## Project Structure

```
vice-community-bot/
├── index.js                        # Entrypoint: client login and listener wiring only
├── lib/
│   ├── client.js                   # The shared Client instance (intents, partials)
│   ├── config.js                   # Everything derived from .env
│   ├── utils.js                    # Guild/role/permission helpers
│   ├── staff-log.js                # Staff log channel embeds
│   ├── verification.js             # The verified role, every route to it
│   ├── subscriber-tier.js          # Subscriber detection from tier roles, used by activity exemption
│   ├── reconciliation.js           # Hourly reconciliation (Feature C)
│   ├── applications/
│   │   ├── index.js                # What the rest of the bot uses: settings, lookups, reports
│   │   ├── posts.js                # Forum posts, staff-only flags and votes
│   │   ├── post.js                 # What a post says, within Discord's limits
│   │   ├── decisions.js            # Approve, Deny and Needs info
│   │   ├── waiver.js               # Closes the applications of people verified another way
│   │   ├── removal.js              # The one kick, for Deny and the waiting room
│   │   ├── waiting-room.js         # Reminders, removals and the daily report for those who have not applied
│   │   ├── open-applicants.js      # Who has an open application, for activity and /purge
│   │   ├── join.js                 # The message for someone who joins unverified
│   │   ├── api.js                  # Every call to the API, and telling a no from no answer
│   │   ├── settings.js             # Settings from Django admin, with a saved copy
│   │   ├── outbox.js               # The saved queue of updates to the API
│   │   ├── storage.js              # Private files, written whole or not at all
│   │   └── text.js                 # Making what applicants wrote safe to post
│   ├── announcements.js            # Posting to the Vicers site API
│   ├── events.js                   # Event mirroring, RSVP DMs, 15-minute reminders
│   ├── slash-commands.js           # Slash command definitions and routing
│   ├── prefix-commands.js          # !verify / !announce routing
│   ├── radar/
│   │   ├── index.js                # Vice Radar (Feature E)
│   │   ├── dm-plan.js              # Who gets a DM, and the DM payloads (pure)
│   │   ├── phrase-bank.js          # Loads data/radar-phrases.json on every pick
│   │   ├── dm-games/
│   │   │   ├── index.js            # Registry wiring: seed, learn games, review cards, decisions
│   │   │   ├── store.js            # Atomic state file, per-game status, policy, corrupt-file handling
│   │   │   ├── panel.js            # Review card and /radar-dm-games review panel (embeds, buttons)
│   │   │   └── commands.js         # /radar-dm-games and its button handlers (owner only)
│   │   └── game-digest/
│   │       ├── index.js            # Sampler, Sunday scheduler, the post, history queue
│   │       ├── digest.js           # Window maths, ranking, the embed (pure)
│   │       ├── identity.js         # Activity to one game key (pure)
│   │       ├── store.js            # Hourly buckets, week records, retention
│   │       ├── games-config.js     # Alias and exclude lists, with seeds
│   │       └── commands.js         # /radar-digest-preview and /radar-games
│   ├── activity/
│   │   ├── index.js                # State, signal capture, classification, role swaps
│   │   ├── seeding.js              # One-time message-history backfill (resumable)
│   │   ├── ghost-scan.js           # Full message-history count for the Ghost label
│   │   ├── role-sweep.js           # Daily Active/Inactive/Ghost labeling
│   │   ├── purge.js                # /purge and /purge-exempt (activity's only removal path)
│   │   └── report.js               # /activity
│   ├── gamer-id/
│   │   ├── index.js                # Forum scan, delete logic, leave debounce, reconcile
│   │   ├── state.js                # Persisted on/off setting for the automatic paths
│   │   └── command.js              # /gamer-id-sweep and /gamer-id-cleanup
│   ├── introductions/
│   │   ├── index.js                # Thread scan, delete logic, leave debounce, reconcile
│   │   ├── state.js                # Persisted on/off setting for the automatic paths
│   │   └── command.js              # /intros-sweep and /intros-cleanup
│   ├── motw/
│   │   ├── index.js                # Counting, Monday tick, selection, post, role transfer
│   │   ├── window.js               # Pure Monday-to-Monday window math
│   │   ├── store.js                # motw-state.json: weekly counts and results
│   │   ├── copy.js                 # Announcement wording
│   │   └── command.js              # /motw status and /motw standings
│   └── lobby/
│       ├── index.js                # Public surface, listeners, boot announcement
│       ├── guilds.js               # Which guilds run lobbies
│       ├── state.js                # Persisted state and the seat/waitlist machine
│       ├── time.js                 # Zones, slot generation, blocks, weekly recurrence
│       ├── free-days.js            # Holidays that count as weekend days, plus the editable file
│       ├── games.js                # Member-submitted game registry rules
│       ├── render.js               # Cards, board, panels, DMs (pure builders)
│       ├── components.js           # Buttons, selects, modals
│       ├── commands.js             # Command definitions, handlers, autocomplete
│       ├── stages.js               # Pure reminder-timing decisions
│       ├── channel-guard.js        # Keeps the LFG channel to slash commands only
│       ├── sweep.js                # Minute sweep: stages, nudges, series, pruning
│       ├── board.js                # Board upsert and the daily re-post
│       ├── crews.js                # Play-again crew formation
│       ├── stats.js                # /lobby-stats aggregation
│       └── copy.js                 # Every user-facing string
├── data/
│   └── radar-phrases.json          # Vice Radar copy (never committed; edit live on the server)
├── event-reminder-state.json       # Runtime reminder state (never committed)
├── activity-state.json             # Activity timestamps and exemptions (never committed)
├── purge-log.jsonl                 # Permanent per-member purge record (never committed)
├── gamer-id-log.jsonl              # Permanent per-message deletion record (never committed)
├── gamer-id-state.json             # Gamer ID cleanup on/off setting (never committed)
├── lobby-state.json                # LFG profiles, lobbies, crews, series (never committed)
├── radar-digest-state.json         # Game minutes, week records, history queue (never committed)
├── radar-dm-games-state.json       # Per-game DM allow/block registry and policy (never committed)
├── test/                           # node:test unit tests for the pure LFG and Radar modules
├── .gitignore
├── package.json
└── README.md
```

`data/radar-phrases.json` is read fresh on every Vice Radar post, so editing it on the
server changes the copy on the next post with no restart and no redeploy. It is not in
version control, so keep a master copy elsewhere; if it is missing or malformed, Radar
logs a warning and falls back to three built-in phrases rather than going silent.

---

## Built By

[FullStackHoward](https://www.fullstackhoward.com)
